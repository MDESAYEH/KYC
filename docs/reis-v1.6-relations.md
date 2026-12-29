# REIS V1.6: related parties (21/12/2026)

Source: `AIIB - Reis KYC API - SearchOnboardCustomer Flow V1.6.docx`, the V1.6 Postman collection, and Vneuron's
answers of 22/12/2026. The inline V1.5 shape (relation data inside the customer call) is **obsolete**: only V1.6 is
sent, the two shapes are never mixed.

## Calls of one company revision

1. **Removed relationships** (`POST /customers/v1/upsert-connexions-customer`): the relationships the previous
   revision REIS answered (staging REQUEST of the latest `S` row below this `SEQ_NO`) held and this one no longer
   holds: a related party removed, or one of its relationship types. One request for all of them. Sent **before** the
   new revision (Vneuron). `relationEndDate`: the date of the new revision, **provisional** until FLEXCUBE says where
   it keeps the removal date. Owner and party keep the `systemId` the previous revision sent; `systemName` is always
   the current one (`FLEXCUBE`): REIS matches it case-sensitively, and Vneuron aligned the UAT customers created as
   `Flexcube` to `FLEXCUBE` on 23/12/2026 (production stock imported as `FLEXCUBE`). A relationship REIS does not
   know returns HTTP 400 (Vneuron 23/12/2026): the revision stops there (`E`, in the daily report) so a person checks
   the owner left open; a relationship already ended returns 200, so sending every step again is safe. A previous REQUEST that cannot be read stops the revision
   (`PREVIOUS_REQUEST_UNREADABLE`, a person decides): removed owners are never guessed.
2. **One call per related party** (`searchOnboardCustomer`, formId 3 individual / 4 organization, its own `systemId`).
   HTTP 200 means the relation was created or updated; the status it returns does not matter (Vneuron).
3. **The company** (formId 2): `relations` hold references only:
   `{ systemName, systemId, relationshipId, items: {} }`.

An individual is one call (formId 1, `relations: []`). Every call authenticates afresh (as before).

`customer_type` inside `items` (V1.6 document of 23/12/2026, mandatory): `"customer"` in the customer call (formId 1
and 2), `"beneficial"` in every related party call (formId 3 and 4); the references in the customer's `relations` keep
`items: {}`. It is part of the stored plan, so the first revision built after the deployment differs from the one
stored before it: an `R` is sent once even with unchanged data, and a refused request (`E`) is checked again once.

The first failure stops the sequence: the company is never sent without all its related parties. Failures follow the
customer call's rules, with their own stage and code (`REIS_RELATION_*`, `REIS_DISABLE_RELATION_*`): a 4xx is a data
refusal (the revision waits for corrected data), a timeout / 5xx / reset is uncertain and the poller sends the whole
revision again. This is safe: REIS identifies a customer and a relation by `systemName` + `systemId` and **updates**
it when it is sent again, it never creates a second one (Vneuron, 22/12/2026). Sending only the company again would
also be accepted; the adapter repeats every step (simpler, same result).

## What the staging REQUEST column keeps

The **plan** of the revision: the company and every related party with its data and `relationshipId` (the shape the
transformer has always built). It is what an unchanged `R` is compared with, and what step 1 compares with.

## Owner systemId (Abhilash 22/12/2026)

The party's own identifier, no company CIF prefix (`relatedPartySystemId`, `src/flexcube/related-party.ts`):
individual `NATIONAL_ID`, else `PASSPORT_NUMBER`; company `TIN`. One person owning two companies is one REIS record.
Refused (validation, nothing sent): the identifier missing, equal to the company's own CIF, or repeated in one company.
Owners already sent with the old `<CIF>-<document>` id: the next revision of that company finds those ids gone, ends
the old relationships first, then sends the parties with the new id.

## relationEndDate (Abhilash 22/12/2026)

The date of the revision that no longer holds the owner: `STTM_KYC_MASTER.CHECKER_DT_STAMP` (the authorized change),
else `MAKER_DT_STAMP`, read with the company (`CORPORATE_KYC_SQL`, `KYC_CHANGE_DATE`). It is the FLEXCUBE business
date (UAT1: 2026-05-31). It is the date of the whole revision, not of each owner. Today's local date only when
FLEXCUBE gave none (`relationEndDate`, `src/kyc/kyc.workflow.ts`); that case is logged as
`reis.relations.endDateFallback` (count only) so the date can be checked in REIS.

## Key persons with their own KYC and CIF (FLEXCUBE_KEYPERSON_IDENTITY)

Agreed in principle on 24/12/2026 (bank, Finexta, Vneuron), confirmed by Finexta on 27/12/2026: each key person has
their own retail or corporate KYC and CIF; in STDKYCMN, Key Persons, `KYC_ID` holds that KYC's `KYC_REF_NO` (typed by
the user, mandatory, primary key); one KYC has exactly one CIF; the key person's CIF goes through the trigger like any
customer; a change of the key person's KYC sets R on that KYC only, not on the linked companies.

| Value                                       | systemId of the party                                | Party call                                                                                                         | Company waits                                           |
| ------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------- |
| `DOCUMENT` (default)                        | NATIONAL_ID, else PASSPORT_NUMBER; TIN for a company | formId 3 / 4, key person row data                                                                                  | no                                                      |
| `CIF_PARTY`                                 | the CIF of the KYC in `KYC_ID`                       | formId 3 / 4, key person row data                                                                                  | no                                                      |
| `CIF_REFERENCE`                             | the CIF of the KYC in `KYC_ID`                       | none: existing REIS customer referenced (SC-016)                                                                   | until REIS answered the key person's own KYC            |
| `CIF` (Vneuron 28/12/2026, the rule to use) | the CIF of the KYC in `KYC_ID`                       | per key person: none when their customer has an account (existing REIS customer), formId 3 / 4 when they have none | for the key persons with an account, as `CIF_REFERENCE` |

With `CIF_*`, before REIS, `KYC_ID` must reference an authorized (`AUTH_STAT` A), open (`RECORD_STAT` O) KYC of the
right type (R = individual, C = company; it must match the CUSTOM row's type when there is one) with exactly one CIF,
other than the company itself and not twice in the company; otherwise the company fails validation, naming the field.
With `CIF_REFERENCE` the company fails validation with `RELATED_PARTY_NOT_IN_REIS` while a key person's own KYC has no
REIS answer in the adapter, and the recheck sends it once it has. The plan keeps the key person's `KYC_REF_NO`
(`existingCustomer`, `kycRefNo`), never sent to REIS. Moving from `DOCUMENT` to a `CIF_*` value ends, on each
company's next revision, the relationships sent with the old identifiers and creates the new ones (UAT; Production
starts with the chosen value).

`CIF` also applies Vneuron's answers of 28/12/2026:

- **An individual key person without any account** (an individual KYC that another company's key persons reference in
  `KYC_ID`, and no account not closed in `STTM_CUST_ACCOUNT`; one waiting for authorization counts) is never sent to
  REIS as a customer: the submission fails validation with `NO_ACCOUNT_YET` and the recheck sends it as a customer
  once it has an account. Such a key person reaches REIS only as a related party (formId 3), so a party call never
  overwrites a customer's own KYC form. Companies, and individuals no company references, are sent as usual, with or
  without an account (bank 29/12/2026). An individual's CIF processed before any company references it is sent as a
  customer: branches open the company's key persons before the key person's own CIF, or the CIF waits for an account.
- **A key person's change** (their own KYC's new revision, U or R, sent or refused before REIS) sets R on every company
  whose key persons reference it (`STTM_KYC_CORP_KEYPERSONS.KYC_ID`), trigger P only
  (`flexcube.trigger.linkedCompaniesRevalued`). The key person's `STTM_KYC_MASTER.MOD_NO` is kept in the company's
  plan (`kycModNo`, never sent), so that revaluation differs from the previous one and is sent.
- **Company PEP** (formId 2 `pep`, "Any related party is a PEP?"): true when the company's own flag is Y or any key
  person is PEP (Y) in their own KYC (`STTM_KYC_RETAIL.PEP`, else `STTM_KYC_CORPORATE_CUSTOM.PEP`).

- **The party data of a key person without an account** (`CIF`, formId 3; Finexta 28/12/2026) comes from their own
  KYC, else their CIF: names `STTM_KYC_RETAIL_CUSTOM` else `STTM_CUST_PERSONAL`; birth date, passport number and
  expiry `STTM_KYC_RETAIL` else `STTM_CUST_PERSONAL`; nationality `STTM_KYC_RETAIL` else `STTM_CUSTOMER`, and the
  same value as citizenship; passport issue date and national ID `STTM_CUST_PERSONAL` only. The place of issue has no
  named source and stays the key person row's. A company key person (formId 4): `STTM_KYC_CORPORATE_CUSTOM`
  business name, `STTM_KYC_CORPORATE` country and trade licence. A missing field fails validation as
  `RELATED_PARTIES[n].KYC.<column>`.
- **A first account** does not touch the CIF or the KYC (Finexta 28/12/2026: account creation only checks
  `REIS_FINAL_STATUS`), so a key person who opens an account is not resent by a trigger: the recheck of their
  `NO_ACCOUNT_YET` case sends them. With many key persons without an account, their rechecks share the recheck pass.

## Open

- Relationship start date: none is sent, so REIS sets the time of each update (Vneuron 23/12/2026: it depends on the
  payload). The V1.6 field and its FLEXCUBE source are to be confirmed (Vneuron, Abhilash).
- Ended relationships must stay listed with their end date (Vneuron 23/12/2026); on UAT the ended one of customer 396
  was no longer listed after the next update: to check with Vneuron.

- A related party that is already a customer in REIS (reference only, no step 2 call): not used, owners have no CIF.
