import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  CanonicalCorporateCustomer,
  CanonicalCorporateRelation,
  CanonicalIndividualCustomer,
  CanonicalIndividualRelation,
  CanonicalRelatedPerson,
  CanonicalKycCustomer,
  CustomerType,
} from '../canonical';
import { requireText } from '../canonical/field-guards';
import {
  InvalidFieldValueError,
  MissingRequiredFieldError,
  AwaitingAccountError,
} from '../canonical/transformation.errors';
import { parseStrictNumber } from '../common/strict-number';
import { CORPORATE_RELATION_IDS } from '../reis/dto';
import { FlexcubeCustomerRequest, FlexcubeRelatedPartyDto } from './dto/flexcube-customer.request';
import {
  FLEXCUBE_DATE_NORMALIZER,
  IFlexcubeDateNormalizer,
  InvalidFlexcubeDateError,
} from './flexcube-date-normalizer';
import { FLEXCUBE_RESIDENT_PARSER, IFlexcubeResidentParser } from './flexcube-resident-parser';
import { IFlexcubeToCanonicalMapper } from './flexcube.interfaces';
import {
  relatedPartySystemId,
  KEYPERSON_IDENTITY,
  KEYPERSON_TYPES,
  keypersonTypeOfKyc,
  KeypersonIdentity,
  RELATIONSHIP_CODE_TO_REIS_ID,
} from './related-party';

/**
 * FLEXCUBE inbound DTO -> CanonicalKycCustomer. Pure and synchronous: no REIS code translation
 * (that is the transformer's job), no I/O, no persistence.
 *
 * Does here: required-field checks, Y/N -> boolean, date normalization (through the injected,
 * swappable IFlexcubeDateNormalizer), strict numeric parsing, resident interpretation (injected
 * IFlexcubeResidentParser), the single FUND_SOURCE as a one-element income list. Does NOT: alter
 * reference values (only the key persons' KYC_ID and RELATIONSHIP code are trimmed), guess
 * formats, or default anything. Typed TransformationErrors are raised for bad input.
 */
@Injectable()
export class FlexcubeToCanonicalMapper implements IFlexcubeToCanonicalMapper {
  constructor(
    @Inject(FLEXCUBE_DATE_NORMALIZER) private readonly dates: IFlexcubeDateNormalizer,
    @Inject(FLEXCUBE_RESIDENT_PARSER) private readonly resident: IFlexcubeResidentParser,
    @Optional()
    @Inject(KEYPERSON_IDENTITY)
    private readonly identity: KeypersonIdentity = 'DOCUMENT',
  ) {
    this.identity = identity ?? 'DOCUMENT';
  }

  map(request: FlexcubeCustomerRequest): CanonicalKycCustomer {
    // an individual key person without any account is not a REIS customer (Vneuron 28/12/2026): it waits for its
    // first account. Companies and individuals that are no company's key person are sent as usual (bank 29/12/2026).
    if (
      this.identity === 'CIF' &&
      request.CUSTOMER_TYPE === 'INDIVIDUAL' &&
      request.ACCOUNT_COUNT === 0 &&
      (request.KEYPERSON_OF ?? 0) > 0
    ) {
      throw new AwaitingAccountError();
    }
    const base = {
      kycRefNo: requireText(request.KYC_REF_NO, 'KYC_REF_NO'),
      customerNo: this.optional(request.CUSTOMER_NO) ?? null,
      accountManagerLogin: requireText(request.ACCOUNT_MANAGER_LOGIN, 'ACCOUNT_MANAGER_LOGIN'),
      accountManagerEmail: requireText(request.ACCOUNT_MANAGER_EMAIL, 'ACCOUNT_MANAGER_EMAIL'),
      pep: this.yesNo(request.PEP, 'PEP'),
      productCodes: this.list(request.PRODUCT_CODES, 'PRODUCT_CODES'),
      distributionChannel: requireText(request.DISTRIBUTION_CHANNEL, 'DISTRIBUTION_CHANNEL'),
    };
    switch (request.CUSTOMER_TYPE) {
      case 'INDIVIDUAL':
        return this.individual(base, request);
      case 'CORPORATE':
        return this.corporate(base, request);
      default:
        throw new InvalidFieldValueError('CUSTOMER_TYPE', 'expected INDIVIDUAL or CORPORATE');
    }
  }

  private individual(
    base: BaseFields,
    request: FlexcubeCustomerRequest,
  ): CanonicalIndividualCustomer {
    const i = request.individual;
    if (!i) throw new MissingRequiredFieldError('individual');
    const out: CanonicalIndividualCustomer = {
      ...base,
      customerType: CustomerType.INDIVIDUAL,
      firstName: requireText(i.FIRST_NAME, 'FIRST_NAME'),
      lastName: requireText(i.LAST_NAME, 'LAST_NAME'),
      birthDate: this.date(requireText(i.BIRTH_DATE, 'BIRTH_DATE'), 'BIRTH_DATE'),
      relationPep: this.yesNo(i.RELATION_PEP, 'RELATION_PEP'),
      nationality: requireText(i.NATIONALITY, 'NATIONALITY'),
      citizenship: requireText(i.CITIZENSHIP, 'CITIZENSHIP'),
      profession: requireText(i.PROFESSION, 'PROFESSION'),
      accountPurpose: requireText(i.ACC_PURPOSE, 'ACC_PURPOSE'),
      isResident: this.resident.parse(requireText(i.RESIDENT, 'RESIDENT')),
      selectedIncomeSources: [requireText(i.FUND_SOURCE, 'FUND_SOURCE')],
      monthlyIncome: this.number(i.MONTHLY_INCOME, 'MONTHLY_INCOME'),
    };
    this.assign(out, 'birthPlace', this.optional(i.BIRTH_PLACE));
    this.assign(out, 'documentTypeRaw', this.optional(i.TIN));
    this.assign(out, 'nid', this.optional(i.NID));
    const expiry = this.optional(i.EXPIRY_DATE);
    if (expiry !== undefined) out.expiryDate = this.date(expiry, 'EXPIRY_DATE');
    return out;
  }

  private corporate(
    base: BaseFields,
    request: FlexcubeCustomerRequest,
  ): CanonicalCorporateCustomer {
    const c = request.corporate;
    if (!c) throw new MissingRequiredFieldError('corporate');
    if (!Array.isArray(c.OPERATION_COUNTRY) || c.OPERATION_COUNTRY.length === 0) {
      throw new MissingRequiredFieldError('OPERATION_COUNTRY');
    }
    const out: CanonicalCorporateCustomer = {
      ...base,
      customerType: CustomerType.CORPORATE,
      // CONFIRMED: STTM_KYC_CORPORATE_CUSTOM.CRP_BUSINESS_NAME is REIS business_name.
      businessName: requireText(c.CRP_BUSINESS_NAME, 'CRP_BUSINESS_NAME'),
      incorporationCountry: requireText(c.PARENT_CMPNY_COUNTRY, 'PARENT_CMPNY_COUNTRY'),
      operationCountries: c.OPERATION_COUNTRY.map((v, n) =>
        requireText(v, `OPERATION_COUNTRY[${n}]`),
      ),
      legalEntity: requireText(c.LEGAL_ENTITY, 'LEGAL_ENTITY'),
      activity: requireText(c.ACTIVITY, 'ACTIVITY'),
      accountPurpose: requireText(c.ACC_PURPOSE, 'ACC_PURPOSE'),
      sourceOfIncome: requireText(c.SOURCE_OF_INCOME, 'SOURCE_OF_INCOME'),
      financialInfo: this.number(c.FIN_INFO, 'FIN_INFO'),
    };
    this.assign(out, 'tradeNo', this.optional(c.TRADE_NO));
    const related = this.relatedPersons(base.kycRefNo, base.customerNo, c.RELATED_PARTIES);
    if (related.length > 0) out.relatedPersons = related;
    // V1.6 formId 2 pep = "Any related party is a PEP?" (Vneuron 28/12/2026): the company's own flag or any key
    // person flagged PEP in their own KYC
    if (this.identity === 'CIF' && (c.RELATED_PARTIES ?? []).some((p) => p.PERSON_PEP === 'Y')) {
      out.pep = true;
    }
    return out;
  }

  // ---- related parties (STTM_KYC_CORP_KEYPERSONS) ------------------------------------------

  /**
   * Validates every key person and builds the canonical related persons. Any problem rejects the
   * whole request (nothing is dropped or defaulted); errors name the field, never the value.
   */
  private relatedPersons(
    companyKycRefNo: string,
    companyCif: string | null,
    parties: FlexcubeRelatedPartyDto[] | undefined,
  ): CanonicalRelatedPerson[] {
    if (parties === undefined || parties === null) return [];
    if (!Array.isArray(parties))
      throw new InvalidFieldValueError('RELATED_PARTIES', 'expected a list');
    const seen = new Set<string>();
    return parties.map((original, n) => {
      const at = (field: string) => `RELATED_PARTIES[${n}].${field}`;
      if (this.identity !== 'DOCUMENT') {
        return this.cifRelatedPerson(companyKycRefNo, companyCif, original, n, seen);
      }
      const p = original;
      // The party type lives in the CUSTOM row (UAT1 17/11/2026): without it nothing can be decided.
      if (p.HAS_CUSTOM_ROW === false) {
        throw new MissingRequiredFieldError(at('STTM_KYC_CORP_KEYPERSONS_CUSTOM'));
      }
      // systemId = the party's own identifier (Abhilash 22/12/2026): NATIONAL_ID, else PASSPORT_NUMBER; TIN for a company.
      const cif = requireText(companyCif ?? undefined, 'CUSTOMER_NO');
      const id = relatedPartySystemId(p);
      if (id === undefined) {
        throw new MissingRequiredFieldError(
          at(p.KYC_KEYPERSON_TYPE === 'C' ? 'TIN' : 'PASSPORT_NUMBER'),
        );
      }
      const systemId = id.systemId;
      if (systemId === cif.trim()) {
        throw new InvalidFieldValueError(at(id.field), "equal to the company's own systemId");
      }
      if (seen.has(systemId)) {
        throw new InvalidFieldValueError(at(id.field), 'duplicate within the same company');
      }
      seen.add(systemId);
      return this.partyWithData(p, n, {
        parentKycRefNo: companyKycRefNo,
        systemId,
        relationshipId: this.relationshipId(p, n),
      });
    });
  }

  /**
   * FLEXCUBE_KEYPERSON_IDENTITY = CIF_PARTY / CIF_REFERENCE: KYC_ID (typed by the user) must be the KYC_REF_NO of an
   * authorized, open KYC of the right type with exactly one CIF; that CIF is the systemId. Errors name the field.
   */
  private cifRelatedPerson(
    companyKycRefNo: string,
    companyCif: string | null,
    p: FlexcubeRelatedPartyDto,
    n: number,
    seen: Set<string>,
  ): CanonicalRelatedPerson {
    const at = (field: string) => `RELATED_PARTIES[${n}].${field}`;
    const cif = requireText(companyCif ?? undefined, 'CUSTOMER_NO');
    const kycRefNo = requireText(p.KYC_ID, at('KYC_ID')).trim();
    if (p.PERSON_KYC_TYPE === undefined) {
      throw new InvalidFieldValueError(at('KYC_ID'), 'no KYC with this reference');
    }
    if (p.PERSON_KYC_AUTH_STAT !== 'A' || (p.PERSON_KYC_RECORD_STAT ?? 'O') !== 'O') {
      throw new InvalidFieldValueError(
        at('KYC_ID'),
        'the referenced KYC is not authorized and open',
      );
    }
    const type = keypersonTypeOfKyc(p.PERSON_KYC_TYPE);
    if (type === undefined) {
      throw new InvalidFieldValueError(
        at('KYC_ID'),
        'the referenced KYC is neither retail nor corporate',
      );
    }
    if (
      p.HAS_CUSTOM_ROW &&
      KEYPERSON_TYPES.includes(p.KYC_KEYPERSON_TYPE) &&
      p.KYC_KEYPERSON_TYPE !== type
    ) {
      throw new InvalidFieldValueError(
        at('KYC_KEYPERSON_TYPE'),
        'differs from the type of the referenced KYC',
      );
    }
    if (p.PERSON_CIF_COUNT !== 1 || p.PERSON_CIF === undefined) {
      throw new InvalidFieldValueError(
        at('KYC_ID'),
        p.PERSON_CIF_COUNT
          ? 'the referenced KYC has more than one CIF'
          : 'the referenced KYC has no CIF',
      );
    }
    const systemId = p.PERSON_CIF.trim();
    if (systemId === cif.trim() || kycRefNo === companyKycRefNo) {
      throw new InvalidFieldValueError(at('KYC_ID'), 'references the company itself');
    }
    if (seen.has(systemId)) {
      throw new InvalidFieldValueError(at('KYC_ID'), 'duplicate within the same company');
    }
    seen.add(systemId);
    const typed = { ...p, KYC_KEYPERSON_TYPE: type };
    const common = {
      parentKycRefNo: companyKycRefNo,
      systemId,
      relationshipId: this.relationshipId(typed, n),
      ...(p.PERSON_KYC_MOD_NO !== undefined ? { personKycModNo: p.PERSON_KYC_MOD_NO } : {}),
    };
    const existingCustomer =
      this.identity === 'CIF_REFERENCE' ||
      (this.identity === 'CIF' && (p.PERSON_ACCOUNTS ?? 0) > 0);
    if (existingCustomer) {
      return {
        ...common,
        relatedPartyType: type === 'C' ? CustomerType.CORPORATE : CustomerType.INDIVIDUAL,
        existingCustomer: true,
        kycRefNo,
      };
    }
    // CIF, key person without an account: a party call with their own KYC's data (Abhilash 28/12/2026)
    if (this.identity === 'CIF') return this.partyFromOwnKyc(typed, n, common);
    // CIF_PARTY: a party call with the key person row's data
    if (p.HAS_CUSTOM_ROW === false) {
      throw new MissingRequiredFieldError(at('STTM_KYC_CORP_KEYPERSONS_CUSTOM'));
    }
    return this.partyWithData(typed, n, common);
  }

  /**
   * The party's data from their own KYC (KYC first, else CIF; Abhilash 28/12/2026). Citizenship = nationality. Fields
   * named in errors as the key person's: RELATED_PARTIES[n].KYC.<column>.
   */
  private partyFromOwnKyc(
    p: FlexcubeRelatedPartyDto,
    n: number,
    common: {
      parentKycRefNo: string;
      systemId: string;
      relationshipId: number;
      personKycModNo?: number;
    },
  ): CanonicalRelatedPerson {
    const at = (field: string) => `RELATED_PARTIES[${n}].KYC.${field}`;
    if (p.KYC_KEYPERSON_TYPE === 'C') {
      const out: CanonicalCorporateRelation = {
        ...common,
        relatedPartyType: CustomerType.CORPORATE,
        businessName: requireText(p.PERSON_BUSINESS_NAME, at('CRP_BUSINESS_NAME')),
        nationality: requireText(p.PERSON_COMPANY_COUNTRY, at('PARENT_CMPNY_COUNTRY')),
      };
      this.assign(out, 'tradeNo', this.optional(p.PERSON_TRADE_NO));
      return out;
    }
    const nationality = requireText(p.PERSON_NATIONALITY, at('NATIONALITY'));
    const out: CanonicalIndividualRelation = {
      ...common,
      relatedPartyType: CustomerType.INDIVIDUAL,
      firstName: requireText(p.PERSON_FIRST_NAME, at('FIRST_NAME')),
      lastName: requireText(p.PERSON_LAST_NAME, at('LAST_NAME')),
      birthDate: this.date(requireText(p.PERSON_BIRTH_DATE, at('BIRTH_DATE')), at('BIRTH_DATE')),
      nationality,
      citizenship: nationality,
      nid: requireText(p.PERSON_PASSPORT_NO, at('PASSPORT_NO')),
      issueDate: this.date(
        requireText(p.PERSON_PPT_ISS_DATE, at('PPT_ISS_DATE')),
        at('PPT_ISS_DATE'),
      ),
      validUntil: this.date(
        requireText(p.PERSON_PPT_EXP_DATE, at('PASSPORT_EXPIRY_DATE')),
        at('PASSPORT_EXPIRY_DATE'),
      ),
    };
    this.assign(out, 'birthPlace', this.optional(p.PERSON_BIRTH_PLACE));
    // no source named for the place of issue in the KYC / CIF: the key person row's, when filled
    this.assign(out, 'issuePlace', this.optional(p.PLACE_OF_ISSUE));
    this.assign(out, 'nationalId', this.optional(p.PERSON_NATIONAL_ID));
    return out;
  }

  /** The party's data from the key person row (formId 3 / 4). */
  private partyWithData(
    p: FlexcubeRelatedPartyDto,
    n: number,
    common: {
      parentKycRefNo: string;
      systemId: string;
      relationshipId: number;
      personKycModNo?: number;
    },
  ): CanonicalRelatedPerson {
    const at = (field: string) => `RELATED_PARTIES[${n}].${field}`;
    if (p.KYC_KEYPERSON_TYPE === 'C') {
      const out: CanonicalCorporateRelation = {
        ...common,
        relatedPartyType: CustomerType.CORPORATE,
        businessName: requireText(p.NAME, at('NAME')),
        nationality: requireText(p.ADDRESS_COUNTRY, at('ADDRESS_COUNTRY')),
      };
      this.assign(out, 'tradeNo', this.optional(p.TIN));
      return out;
    }
    const out: CanonicalIndividualRelation = {
      ...common,
      relatedPartyType: CustomerType.INDIVIDUAL,
      firstName: requireText(p.FIRST_NAME, at('FIRST_NAME')),
      lastName: requireText(p.LAST_NAME, at('LAST_NAME')),
      birthDate: this.date(requireText(p.DATE_OF_BIRTH, at('DATE_OF_BIRTH')), at('DATE_OF_BIRTH')),
      nationality: requireText(p.NATIONALITY, at('NATIONALITY')),
      citizenship: requireText(p.ADDRESS_COUNTRY, at('ADDRESS_COUNTRY')),
      nid: requireText(p.PASSPORT_NUMBER, at('PASSPORT_NUMBER')),
      issueDate: this.date(
        requireText(p.PASSPORT_ISSUE_DATE, at('PASSPORT_ISSUE_DATE')),
        at('PASSPORT_ISSUE_DATE'),
      ),
      validUntil: this.date(
        requireText(p.PASSPORT_EXPIRY_DATE, at('PASSPORT_EXPIRY_DATE')),
        at('PASSPORT_EXPIRY_DATE'),
      ),
    };
    this.assign(out, 'birthPlace', this.optional(p.PLACE_OF_BIRTH));
    this.assign(out, 'issuePlace', this.optional(p.PLACE_OF_ISSUE));
    this.assign(out, 'nationalId', this.optional(p.NATIONAL_ID));
    return out;
  }

  /** RELATIONSHIP code -> REIS id; unknown codes and codes not allowed for a company are rejected. */
  private relationshipId(p: FlexcubeRelatedPartyDto, n: number): number {
    const field = `RELATED_PARTIES[${n}].RELATIONSHIP`;
    if (!KEYPERSON_TYPES.includes(p.KYC_KEYPERSON_TYPE)) {
      throw new InvalidFieldValueError(
        `RELATED_PARTIES[${n}].KYC_KEYPERSON_TYPE`,
        'expected I or C',
      );
    }
    const code = requireText(p.RELATIONSHIP, field).trim();
    const id = Object.prototype.hasOwnProperty.call(RELATIONSHIP_CODE_TO_REIS_ID, code)
      ? RELATIONSHIP_CODE_TO_REIS_ID[code]
      : undefined;
    if (id === undefined) throw new InvalidFieldValueError(field, 'unknown relationship code');
    if (p.KYC_KEYPERSON_TYPE === 'C' && !CORPORATE_RELATION_IDS.has(id)) {
      throw new InvalidFieldValueError(
        field,
        'relationship not allowed for a company related party',
      );
    }
    return id;
  }

  // ---- helpers ---------------------------------------------------------------------------

  /** Optional text: absent, null or blank means "not provided"; otherwise passed through unchanged. */
  private optional(value: unknown): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') {
      throw new InvalidFieldValueError('optional field', 'expected text');
    }
    return value.trim() === '' ? undefined : value;
  }

  private assign<
    K extends 'birthPlace' | 'documentTypeRaw' | 'nid' | 'tradeNo' | 'issuePlace' | 'nationalId',
  >(target: Partial<Record<K, string>>, key: K, value: string | undefined): void {
    if (value !== undefined) target[key] = value;
  }

  private yesNo(value: unknown, field: string): boolean {
    if (value === 'Y') return true;
    if (value === 'N') return false;
    throw new InvalidFieldValueError(field, 'expected Y or N');
  }

  private date(raw: string, field: string): string {
    try {
      return this.dates.normalize(raw);
    } catch (err) {
      if (err instanceof InvalidFlexcubeDateError) {
        throw new InvalidFieldValueError(field, 'date could not be normalized to YYYY-MM-DD');
      }
      throw err;
    }
  }

  private number(value: unknown, field: string): number {
    const n = parseStrictNumber(value);
    if (n === undefined) throw new InvalidFieldValueError(field, 'not a valid finite number');
    return n;
  }

  /** Required non-empty list of non-blank strings (e.g. PRODUCT_CODES), in the order received. */
  private list(values: unknown, field: string): string[] {
    if (!Array.isArray(values) || values.length === 0) throw new MissingRequiredFieldError(field);
    return values.map((v, n) => requireText(v, `${field}[${n}]`));
  }
}

type BaseFields = {
  kycRefNo: string;
  customerNo: string | null;
  accountManagerLogin: string;
  accountManagerEmail: string;
  pep: boolean;
  productCodes: string[];
  distributionChannel: string;
};
