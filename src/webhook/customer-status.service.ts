import { Inject, Injectable, Logger } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { isPlainObject } from '../common/is-plain-object';
import { FLEXCUBE_STATUS_UPDATER, IFlexcubeStatusUpdater } from '../flexcube/flexcube.interfaces';
import { FlexcubeFinalStatusNotifier } from '../kyc/flexcube-final-status.notifier';
import { KycCase } from '../persistence/kyc-case';
import { IKycCaseRepository, KYC_CASE_REPOSITORY } from '../persistence/persistence.interfaces';
import {
  IWebhookEventRepository,
  NewWebhookEvent,
  WEBHOOK_EVENT_REPOSITORY,
  WebhookEvent,
  WebhookProcessingResult,
} from '../persistence/webhook-event';
import { CustomerStatusDto } from './dto/customer-status.dto';
import { IWebhookSecurityStrategy, WEBHOOK_SECURITY_STRATEGY } from './webhook.interfaces';

export type CustomerStatusResult = Exclude<WebhookProcessingResult, 'PROCESSING'>;

/** Typed internal outcome; the controller maps it to HTTP. Carries no customer data. */
export interface CustomerStatusOutcome {
  result: CustomerStatusResult;
  /** Internal audit event id. */
  eventId: string;
}

export interface CustomerStatusRequest {
  headers: Record<string, string | string[] | undefined>;
  remoteAddress?: string;
  body: unknown;
}

const toInt = (v: unknown): number | null => {
  const n = typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : v;
  return typeof n === 'number' && Number.isInteger(n) ? n : null;
};

const asString = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** A callback body read leniently, before validation. */
interface CallbackFields {
  /** The body's own fields (only their names are ever logged). */
  received: Record<string, unknown>;
  /** The fields to validate: `status` also from "Status", `systemId` also from another spelling or a number. */
  fields: Record<string, unknown>;
  isObject: boolean;
  /** "status" and "Status" are both present with different values: malformed. */
  statusConflict: boolean;
}

/** V1.5 names the field "Status" in its attribute table but the sample uses "status": both are accepted. */
export function readCallbackFields(body: unknown): CallbackFields {
  const isObject = isPlainObject(body);
  const received = isObject ? (body as Record<string, unknown>) : {};
  const statusConflict =
    received.status !== undefined &&
    received.Status !== undefined &&
    received.status !== received.Status;
  const withStatus =
    received.status === undefined && received.Status !== undefined
      ? { ...received, status: received.Status }
      : received;
  return { received, fields: withSystemIdAsText(withStatus), isObject, statusConflict };
}

/**
 * systemId under another spelling (systemID, SystemId, system_id) or as a number (a CIF without its leading zeros)
 * is taken as text; correlation then also tries the CIF without leading zeros.
 */
function withSystemIdAsText(fields: Record<string, unknown>): Record<string, unknown> {
  const idKey = Object.keys(fields).find((k) => /^system_?id$/i.test(k));
  if (idKey === undefined) return fields;
  const idValue = fields[idKey];
  if (typeof idValue === 'number' && Number.isInteger(idValue)) {
    return { ...fields, systemId: String(idValue) };
  }
  return idKey === 'systemId' ? fields : { ...fields, systemId: idValue };
}

/** The safe technical fields of a callback kept in its audit row (never the payload). */
function auditEcho(receivedAt: Date, fields: Record<string, unknown>): NewWebhookEvent {
  return {
    receivedAt,
    systemId: asString(fields.systemId),
    incomingStatus: asString(fields.status),
    incomingCustomerId:
      typeof fields.customerId === 'number' && Number.isInteger(fields.customerId)
        ? fields.customerId
        : null,
    systemName: asString(fields.systemName),
    serviceType: asString(fields.ServiceType),
  };
}

/** Diagnostics of a refused Authorization header without the secret: the scheme word and the length. */
function authorizationShape(header: string | string[] | undefined): {
  authorizationScheme: string | null;
  credentialLength: number;
} {
  const value = typeof header === 'string' ? header.trim() : '';
  if (value === '') return { authorizationScheme: null, credentialLength: 0 };
  const [scheme, ...rest] = value.split(/\s+/);
  if (rest.length === 0)
    return { authorizationScheme: '(no scheme)', credentialLength: scheme.length };
  return { authorizationScheme: scheme, credentialLength: rest.join(' ').length };
}

/**
 * Processes a REIS /customerStatus callback:
 *
 *   security strategy -> validate -> correlate by systemId (= CIF; by the REIS customer id when
 *   REIS sends none) -> idempotent final status -> IFlexcubeStatusUpdater (REIS_FINAL_STATUS)
 *
 * - The REIS final decision is persisted FIRST and is never lost: a FLEXCUBE update failure only
 *   changes `flexcubeUpdateStatus` (no automatic retry exists).
 * - Only the first valid callback (outcome APPLIED) triggers the FLEXCUBE update, so duplicates and
 *   concurrent identical callbacks cause exactly one business effect.
 * - Every callback leaves an audit row with safe technical fields only (never the payload).
 * - Logs carry event id, outcome and internal ids: never payloads, REIS free text or secrets.
 */
@Injectable()
export class CustomerStatusService {
  private readonly logger = new Logger(CustomerStatusService.name);
  private readonly finalStatus: FlexcubeFinalStatusNotifier;

  constructor(
    @Inject(WEBHOOK_SECURITY_STRATEGY) private readonly security: IWebhookSecurityStrategy,
    @Inject(KYC_CASE_REPOSITORY) private readonly cases: IKycCaseRepository,
    @Inject(WEBHOOK_EVENT_REPOSITORY) private readonly events: IWebhookEventRepository,
    @Inject(FLEXCUBE_STATUS_UPDATER) updater: IFlexcubeStatusUpdater,
  ) {
    this.finalStatus = new FlexcubeFinalStatusNotifier(updater, cases);
  }

  async handle(request: CustomerStatusRequest): Promise<CustomerStatusOutcome> {
    const receivedAt = new Date();

    // 1. Security first: nothing of an unauthorized body is read, parsed or stored.
    if (!(await this.authorized(request))) return this.auditSecurityRejection(receivedAt, request);

    // 2. Validate the callback.
    const callback = readCallbackFields(request.body);
    const fields = callback.isObject
      ? await this.withSystemIdFromReisCustomerId(callback.fields)
      : callback.fields;
    const invalid = await this.invalidFieldNames(callback, fields);
    const echo = auditEcho(receivedAt, fields);
    if (invalid.length > 0) return this.auditInvalid(echo, invalid, callback.received);

    // 3. Audit before acting, so an interrupted run stays visible as PROCESSING.
    const event = await this.events.start(echo);

    // 4. Correlate by systemId and apply the final status idempotently.
    const dto = plainToInstance(CustomerStatusDto, fields);
    const applied = await this.cases.applyFinalStatus(dto.systemId, dto.status, dto.customerId);
    if (applied.outcome === 'APPLIED') {
      return this.afterApplied(event, applied.kycCase as KycCase, dto);
    }
    // Nothing applied (duplicate, conflict, unknown case, identity mismatch, inconsistent state, or an uncertain
    // delivery that needs reconciliation): audited, no FLEXCUBE call.
    const caseId = applied.kycCase?.internalId ?? null;
    const done = await this.events.complete(event.eventId, {
      processingResult: applied.outcome,
      kycCaseInternalId: caseId,
      detailCode: applied.outcome,
    });
    return this.finish(done, applied.outcome, caseId);
  }

  /**
   * A /customerStatus request the HTTP layer rejected before it reached the handler (e.g.
   * syntactically invalid JSON). Safe metadata only: the raw body is never available here and is
   * never stored. The security strategy still runs first (it only needs headers / address), so an
   * unauthorized caller is recorded as SECURITY_REJECTED rather than INVALID.
   */
  async auditMalformedRequest(
    request: Omit<CustomerStatusRequest, 'body'>,
    detailCode: string,
  ): Promise<CustomerStatusOutcome> {
    const receivedAt = new Date();
    if (!(await this.authorized({ ...request, body: undefined }))) {
      return this.auditSecurityRejection(receivedAt, request);
    }
    const event = await this.events.start({ receivedAt, detailCode });
    const done = await this.events.complete(event.eventId, {
      processingResult: 'INVALID',
      detailCode,
    });
    return this.finish(done, 'INVALID');
  }

  // ---- helpers ---------------------------------------------------------------------------

  /**
   * REIS UAT sends no systemId (20/11/2026): { _hash, status, customerId, systemName, ServiceType, businessKey }.
   * The case is then found by the REIS customer id stored from the onboarding answer.
   */
  private async withSystemIdFromReisCustomerId(
    fields: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (fields.systemId !== undefined) return fields;
    const reisCustomerId = toInt(fields.customerId) ?? toInt(fields.businessKey);
    const known =
      reisCustomerId === null ? null : await this.cases.findByReisCustomerId(reisCustomerId);
    return known?.reisSystemId
      ? { ...fields, systemId: known.reisSystemId, customerId: reisCustomerId }
      : fields;
  }

  /** Names of the fields that fail validation (never their values). */
  private async invalidFieldNames(
    callback: CallbackFields,
    fields: Record<string, unknown>,
  ): Promise<string[]> {
    if (!callback.isObject || callback.statusConflict) {
      return [callback.statusConflict ? 'status' : 'body'];
    }
    const errors = await validate(plainToInstance(CustomerStatusDto, fields), {
      forbidUnknownValues: true,
    });
    return errors.map((e) => e.property);
  }

  /** An invalid callback: the detail code names the failed fields, e.g. INVALID_PAYLOAD:ServiceType,customerId. */
  private async auditInvalid(
    echo: NewWebhookEvent,
    invalid: string[],
    received: Record<string, unknown>,
  ): Promise<CustomerStatusOutcome> {
    const detailCode = `INVALID_PAYLOAD:${invalid.join(',')}`.slice(0, 100);
    const event = await this.events.start({ ...echo, detailCode });
    const done = await this.events.complete(event.eventId, {
      processingResult: 'INVALID',
      detailCode,
    });
    this.logger.warn({
      event: 'customerStatus.invalid',
      eventId: done.eventId,
      fields: invalid,
      received: Object.keys(received),
    });
    return this.finish(done, 'INVALID');
  }

  private async auditSecurityRejection(
    receivedAt: Date,
    request: Pick<CustomerStatusRequest, 'headers' | 'remoteAddress'>,
  ): Promise<CustomerStatusOutcome> {
    // Diagnostics without the secret: who called, which header names, the auth scheme word and the length.
    this.logger.warn({
      event: 'customerStatus.securityRejected',
      remoteAddress: request.remoteAddress,
      headerNames: Object.keys(request.headers),
      ...authorizationShape(request.headers['authorization']),
    });
    const event = await this.events.start({
      receivedAt,
      processingResult: 'SECURITY_REJECTED',
      detailCode: 'SECURITY_REJECTED',
    });
    const done = await this.events.complete(event.eventId, {
      processingResult: 'SECURITY_REJECTED',
      detailCode: 'SECURITY_REJECTED',
    });
    return this.finish(done, 'SECURITY_REJECTED');
  }

  private async authorized(request: CustomerStatusRequest): Promise<boolean> {
    try {
      return (
        (await this.security.authorize({
          headers: request.headers,
          remoteAddress: request.remoteAddress,
        })) === true
      );
    } catch {
      return false; // a failing strategy never lets a call through
    }
  }

  /** First valid callback: tell FLEXCUBE exactly once; the REIS decision is already stored. */
  private async afterApplied(
    event: WebhookEvent,
    kycCase: KycCase,
    dto: CustomerStatusDto,
  ): Promise<CustomerStatusOutcome> {
    // The REIS final status stays persisted; a failed FLEXCUBE update only changes its own state.
    const { applied } = await this.finalStatus.push(kycCase, dto.status);
    const result: CustomerStatusResult = applied ? 'APPLIED' : 'UPDATE_FAILED';
    const done = await this.events.complete(event.eventId, {
      processingResult: result,
      kycCaseInternalId: kycCase.internalId,
      ...(applied ? {} : { detailCode: 'FLEXCUBE_UPDATE_FAILED' }),
    });
    return this.finish(done, result, kycCase.internalId);
  }

  private finish(
    event: WebhookEvent,
    result: CustomerStatusResult,
    internalId?: string | null,
  ): CustomerStatusOutcome {
    const log = { event: 'customerStatus.processed', eventId: event.eventId, result, internalId };
    if (result === 'APPLIED' || result === 'DUPLICATE') this.logger.log(log);
    else this.logger.warn(log);
    return { result, eventId: event.eventId };
  }
}
