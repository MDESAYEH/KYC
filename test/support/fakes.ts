import { KeypersonIdentity } from '../../src/flexcube/related-party';
import { FlexcubeCustomerRequest } from '../../src/flexcube/dto/flexcube-customer.request';
import { FlexcubeStatusUpdate } from '../../src/flexcube/dto/flexcube-status-update';
import { StrictIsoFlexcubeDateNormalizer } from '../../src/flexcube/flexcube-date-normalizer';
import { YesNoResidentParser } from '../../src/flexcube/flexcube-resident-parser';
import { FlexcubeToCanonicalMapper } from '../../src/flexcube/flexcube-to-canonical.mapper';
import { IFlexcubeStatusUpdater } from '../../src/flexcube/flexcube.interfaces';
import {
  IFlexcubeReturningExecutor,
  SqlBinds,
  SqlRow,
} from '../../src/flexcube/staging/flexcube-staging';
import { assertValidBinds } from '../../src/flexcube/staging/sql-binds';
import { IKycWorkflow, SubmitOptions } from '../../src/kyc/kyc.interfaces';
import { KycSubmissionResult } from '../../src/kyc/kyc-submission.result';
import { KycWorkflow } from '../../src/kyc/kyc.workflow';
import { IReferenceMappingRepository } from '../../src/mapping/mapping.interfaces';
import {
  assertValidMappingInput,
  ReferenceMappingEntry,
  ReferenceMappingInput,
  ReferenceMappingType,
} from '../../src/mapping/reference-mapping';
import { ReferenceMappingService } from '../../src/mapping/reference-mapping.service';
import { SingleSelectionSourceOfIncomeStrategy } from '../../src/mapping/single-source-of-income.strategy';
import {
  IWebhookEventRepository,
  NewWebhookEvent,
  WebhookEvent,
  WebhookEventCompletion,
} from '../../src/persistence/webhook-event';
import { IKycCaseRepository } from '../../src/persistence/persistence.interfaces';
import { CanonicalToReisTransformer } from '../../src/reis/canonical-to-reis.transformer';
import {
  ReisCustomerCallRequest,
  ReisOnboardingResponse,
  ReisRelationDisable,
  ReisRelationOnboardingRequest,
} from '../../src/reis/dto';
import { ReisConfig } from '../../src/reis/reis.config';
import { IReisOnboardingClient } from '../../src/reis/reis.interfaces';
import { ReisCallContext } from '../../src/reis/transport/reis-http.transport';
import { MAPPINGS } from './builders';

/** REIS onboarding client that answers from a script and records what it was sent. Never touches a network. */
export class FakeReis implements IReisOnboardingClient {
  /** customer calls (V1.6 step 2) */
  readonly sent: { payload: ReisCustomerCallRequest; context?: ReisCallContext }[] = [];
  /** every call in order: D = disable, R = relation, C = customer */
  readonly calls: { kind: 'D' | 'R' | 'C'; payload: unknown }[] = [];
  readonly relations: ReisRelationOnboardingRequest[] = [];
  readonly disabled: ReisRelationDisable[][] = [];
  /** errors thrown by the next relation / disable calls (undefined = HTTP 200) */
  readonly relationFailures: (Error | undefined)[] = [];
  readonly disableFailures: (Error | undefined)[] = [];
  private readonly script: (ReisOnboardingResponse | Error)[] = [];

  /** Next answers, in order; an Error is thrown instead of answered. */
  answer(...answers: (ReisOnboardingResponse | Error)[]): this {
    this.script.push(...answers);
    return this;
  }

  async onboardRelation(payload: ReisRelationOnboardingRequest): Promise<void> {
    this.calls.push({ kind: 'R', payload: structuredClone(payload) });
    this.relations.push(structuredClone(payload));
    const failure = this.relationFailures.shift();
    if (failure) throw failure;
  }

  async disableRelations(entries: ReisRelationDisable[]): Promise<void> {
    this.calls.push({ kind: 'D', payload: structuredClone(entries) });
    this.disabled.push(structuredClone(entries));
    const failure = this.disableFailures.shift();
    if (failure) throw failure;
  }

  async onboard(
    payload: ReisCustomerCallRequest,
    context?: ReisCallContext,
  ): Promise<ReisOnboardingResponse> {
    this.calls.push({ kind: 'C', payload: structuredClone(payload) });
    this.sent.push({ payload: structuredClone(payload), context });
    const next = this.script.shift();
    if (next === undefined) throw new Error('FakeReis: no answer scripted for this call');
    if (next instanceof Error) throw next;
    return structuredClone(next);
  }
}

/** FLEXCUBE status updater that records every update; `failWith` makes it throw. */
export class RecordingStatusUpdater implements IFlexcubeStatusUpdater {
  readonly updates: FlexcubeStatusUpdate[] = [];
  failWith: Error | null = null;

  async updateStatus(update: FlexcubeStatusUpdate): Promise<void> {
    this.updates.push({ ...update });
    if (this.failWith) throw this.failWith;
  }
}

/** IKycWorkflow whose submit answers come from a script (for the poller tests). */
export class ScriptedWorkflow implements IKycWorkflow {
  readonly submitted: {
    request: FlexcubeCustomerRequest;
    seqNo: number;
    previousRequest?: string;
  }[] = [];
  readonly previewed: FlexcubeCustomerRequest[] = [];
  /** storedAnswer() per `${kycRefNo}#${seqNo}`. */
  readonly answers = new Map<string, object>();
  private readonly script: (KycSubmissionResult | Error)[] = [];

  constructor(private readonly onCall: (name: string) => void = () => undefined) {}

  willReturn(...results: (KycSubmissionResult | Error)[]): this {
    this.script.push(...results);
    return this;
  }

  async submit(request: FlexcubeCustomerRequest, options: SubmitOptions) {
    this.onCall('workflow.submit');
    this.submitted.push({
      request: structuredClone(request),
      seqNo: options.seqNo,
      ...(options.previousRequest !== undefined
        ? { previousRequest: options.previousRequest }
        : {}),
    });
    const next = this.script.shift();
    if (next === undefined) throw new Error('ScriptedWorkflow: no result scripted');
    if (next instanceof Error) throw next;
    return next;
  }

  /** A stand-in for the REIS body: the fields the tests change. */
  async preview(request: FlexcubeCustomerRequest): Promise<object> {
    this.onCall('workflow.preview');
    this.previewed.push(structuredClone(request));
    return {
      systemId: request.CUSTOMER_NO,
      profession: request.individual?.PROFESSION ?? null,
    };
  }

  async storedAnswer(kycRefNo: string, seqNo: number): Promise<object | null> {
    this.onCall('workflow.storedAnswer');
    return this.answers.get(`${kycRefNo}#${seqNo}`) ?? null;
  }
}

/** IReferenceMappingRepository in memory, seeded with the synthetic MAPPINGS. */
export class InMemoryReferenceMappings implements IReferenceMappingRepository {
  private readonly rows: ReferenceMappingEntry[] = [];

  constructor(entries: readonly (readonly [ReferenceMappingType, string, string])[] = MAPPINGS) {
    for (const [mappingType, flexcubeValue, reisValue] of entries) {
      this.rows.push(this.entry({ mappingType, flexcubeValue, reisValue }));
    }
  }

  async findActive(type: ReferenceMappingType, value: string) {
    return (
      this.rows.find((r) => r.mappingType === type && r.flexcubeValue === value && r.active) ?? null
    );
  }

  async find(type: ReferenceMappingType, value: string) {
    return this.rows.find((r) => r.mappingType === type && r.flexcubeValue === value) ?? null;
  }

  async upsert(input: ReferenceMappingInput): Promise<ReferenceMappingEntry> {
    assertValidMappingInput(input);
    const existing = await this.find(input.mappingType, input.flexcubeValue);
    if (existing) {
      Object.assign(existing, {
        reisValue: input.reisValue,
        description: input.description ?? existing.description,
        active: input.active ?? true,
        updatedAt: new Date(),
      });
      return existing;
    }
    const created = this.entry(input);
    this.rows.push(created);
    return created;
  }

  private entry(input: ReferenceMappingInput): ReferenceMappingEntry {
    const now = new Date();
    return {
      id: this.rows.length + 1,
      mappingType: input.mappingType,
      flexcubeValue: input.flexcubeValue,
      reisValue: input.reisValue,
      description: input.description ?? null,
      active: input.active ?? true,
      createdAt: now,
      updatedAt: now,
    };
  }
}

/** Only systemName is read by the transformer; nothing here is a real endpoint or credential. */
export const TEST_REIS_CONFIG: ReisConfig = Object.freeze({
  baseUrl: 'http://reis.invalid',
  tenant: 'test-tenant',
  userName: 'test-user',
  password: 'not-a-secret',
  timeoutMs: 1000,
  systemName: 'FLEXCUBE',
});

/** The real mapper (strict ISO dates, Y/N resident) and transformer over in-memory reference mappings. */
export function realMapping(
  mappings = new InMemoryReferenceMappings(),
  identity: KeypersonIdentity = 'DOCUMENT',
) {
  const refs = new ReferenceMappingService(mappings);
  return {
    mappings,
    mapper: new FlexcubeToCanonicalMapper(
      new StrictIsoFlexcubeDateNormalizer(),
      new YesNoResidentParser(),
      identity,
    ),
    transformer: new CanonicalToReisTransformer(
      refs,
      new SingleSelectionSourceOfIncomeStrategy(refs),
      TEST_REIS_CONFIG,
    ),
  };
}

/** The real KycWorkflow wired to the given fakes, with the real mapper and transformer. */
export function realWorkflow(deps: {
  cases: IKycCaseRepository;
  reis: IReisOnboardingClient;
  updater: IFlexcubeStatusUpdater;
  mappings?: InMemoryReferenceMappings;
  identity?: KeypersonIdentity;
}): KycWorkflow {
  const { mapper, transformer } = realMapping(deps.mappings, deps.identity);
  return new KycWorkflow(mapper, transformer, deps.cases, deps.reis, deps.updater);
}

/** Webhook audit rows in memory (event ids evt-1, evt-2, ...). */
export class InMemoryWebhookEvents implements IWebhookEventRepository {
  readonly events = new Map<string, WebhookEvent>();
  readonly started: NewWebhookEvent[] = [];
  readonly completed: { eventId: string; completion: WebhookEventCompletion }[] = [];

  async start(input: NewWebhookEvent): Promise<WebhookEvent> {
    this.started.push({ ...input });
    const event: WebhookEvent = {
      eventId: `evt-${this.events.size + 1}`,
      receivedAt: input.receivedAt,
      systemId: input.systemId ?? null,
      incomingStatus: input.incomingStatus ?? null,
      incomingCustomerId: input.incomingCustomerId ?? null,
      systemName: input.systemName ?? null,
      serviceType: input.serviceType ?? null,
      processingResult: input.processingResult ?? 'PROCESSING',
      detailCode: input.detailCode ?? null,
      kycCaseInternalId: input.kycCaseInternalId ?? null,
      processedAt: null,
    };
    this.events.set(event.eventId, event);
    return { ...event };
  }

  async complete(eventId: string, completion: WebhookEventCompletion): Promise<WebhookEvent> {
    this.completed.push({ eventId, completion: { ...completion } });
    const event = this.events.get(eventId);
    if (!event) throw new Error(`Webhook event not found: ${eventId}`);
    Object.assign(event, {
      processingResult: completion.processingResult,
      detailCode: completion.detailCode ?? null,
      ...(completion.kycCaseInternalId !== undefined
        ? { kycCaseInternalId: completion.kycCaseInternalId }
        : {}),
      processedAt: new Date(),
    });
    return { ...event };
  }

  async findByEventId(eventId: string): Promise<WebhookEvent | null> {
    const event = this.events.get(eventId);
    return event ? { ...event } : null;
  }
}

export interface RecordedStatement {
  kind: 'execute' | 'query';
  sql: string;
  binds: SqlBinds;
}

/**
 * IFlexcubeSqlExecutor that records every statement and checks it with assertValidBinds first, like
 * OracleSqlExecutor does (reserved-word or missing / extra binds fail here, offline).
 */
export class RecordingSqlExecutor implements IFlexcubeReturningExecutor {
  readonly statements: RecordedStatement[] = [];
  rowsAffected = 1;
  rows: SqlRow[] = [];
  failWith: Error | null = null;

  async execute(sql: string, binds: SqlBinds): Promise<{ rowsAffected: number }> {
    assertValidBinds(sql, binds);
    this.statements.push({ kind: 'execute', sql, binds: { ...binds } });
    if (this.failWith) throw this.failWith;
    return { rowsAffected: this.rowsAffected };
  }

  /** Value(s) returned by executeReturning per out bind (default: one token when a row changed). */
  returning: Record<string, (string | null)[]> | null = null;

  async executeReturning(
    sql: string,
    binds: SqlBinds,
    outNames: readonly string[],
  ): Promise<{ rowsAffected: number; out: Record<string, (string | null)[]> }> {
    assertValidBinds(sql, { ...binds, ...Object.fromEntries(outNames.map((n) => [n, ''])) });
    this.statements.push({ kind: 'execute', sql, binds: { ...binds } });
    if (this.failWith) throw this.failWith;
    const out =
      this.returning ??
      Object.fromEntries(
        outNames.map((n) => [n, this.rowsAffected === 1 ? ['2026-12-22 10:00:00'] : []]),
      );
    return { rowsAffected: this.rowsAffected, out };
  }

  async query(sql: string, binds: SqlBinds): Promise<SqlRow[]> {
    assertValidBinds(sql, binds);
    this.statements.push({ kind: 'query', sql, binds: { ...binds } });
    if (this.failWith) throw this.failWith;
    return this.rows.map((r) => ({ ...r }));
  }

  get last(): RecordedStatement {
    const last = this.statements[this.statements.length - 1];
    if (!last) throw new Error('RecordingSqlExecutor: no statement recorded');
    return last;
  }
}
