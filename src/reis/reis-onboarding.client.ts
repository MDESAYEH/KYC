import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  ReisCustomerCallRequest,
  ReisOnboardingResponse,
  ReisRelationDisable,
  ReisRelationOnboardingRequest,
} from './dto';
import { parseJsonBody, parseOnboardingResponse } from './reis-response.parser';
import { REIS_HEADERS, REIS_PATHS } from './reis.constants';
import { IReisAuthClient, IReisOnboardingClient, REIS_AUTH_CLIENT } from './reis.interfaces';
import {
  assertSuccessfulResponse,
  ReisCallContext,
  ReisHttpTransport,
} from './transport/reis-http.transport';

/**
 * onboard() = authenticate() -> receive token -> POST searchOnboardCustomer with x-auth-token.
 *
 * - A fresh token is obtained for EVERY onboard call (no caching, no reuse).
 * - The payload is an already-valid REIS request and is sent as received. Since V1.6 a related party is
 *   its own call (onboardRelation) made BEFORE the customer, whose relations are references only.
 * - No retries here: the trigger poller decides when a revision is sent again.
 * - Does not touch persistence; KycWorkflow coordinates clients and repository.
 * - Logs only operation, HTTP status, duration, onboarding status and presence flags - never the
 *   payload, token, or personal data.
 */
@Injectable()
export class ReisOnboardingClient implements IReisOnboardingClient {
  private readonly logger = new Logger(ReisOnboardingClient.name);

  constructor(
    @Inject(REIS_AUTH_CLIENT) private readonly auth: IReisAuthClient,
    private readonly transport: ReisHttpTransport,
  ) {}

  async onboard(
    payload: ReisCustomerCallRequest,
    context: ReisCallContext = {},
  ): Promise<ReisOnboardingResponse> {
    const { correlationId } = context;
    const token = await this.auth.authenticate(context);

    const res = await this.transport.postJson(
      'searchOnboardCustomer',
      REIS_PATHS.searchOnboardCustomer,
      payload,
      { [REIS_HEADERS.token]: token },
      context,
    );
    assertSuccessfulResponse('searchOnboardCustomer', res, correlationId);

    const response = parseOnboardingResponse(
      parseJsonBody(res.body, 'searchOnboardCustomer', correlationId),
      correlationId,
    );
    this.logger.log({
      event: 'reis.onboarding.completed',
      correlationId,
      formId: payload.formId,
      onboardingStatus: response.status,
      hasReisId: response.reisId != null,
      hasRiskCalculationId: response.riskCalculationId != null,
      hasInstruction: response.instruction != null,
      hasErrorMessage: response.errorMessage != null,
    });
    return response;
  }

  /** V1.6 step 1: one related party. HTTP 200 = created or updated in REIS; its status does not matter. */
  async onboardRelation(
    payload: ReisRelationOnboardingRequest,
    context: ReisCallContext = {},
  ): Promise<void> {
    const token = await this.auth.authenticate(context);
    const res = await this.transport.postJson(
      'searchOnboardRelation',
      REIS_PATHS.searchOnboardCustomer,
      payload,
      { [REIS_HEADERS.token]: token },
      context,
    );
    assertSuccessfulResponse('searchOnboardRelation', res, context.correlationId);
    this.logger.log({
      event: 'reis.relation.sent',
      correlationId: context.correlationId,
      formId: payload.formId,
    });
  }

  /** V1.6: ends relationships (one request for all of them). */
  async disableRelations(
    entries: ReisRelationDisable[],
    context: ReisCallContext = {},
  ): Promise<void> {
    const token = await this.auth.authenticate(context);
    const res = await this.transport.postJson(
      'disableRelations',
      REIS_PATHS.upsertConnexionsCustomer,
      entries,
      { [REIS_HEADERS.token]: token },
      context,
    );
    assertSuccessfulResponse('disableRelations', res, context.correlationId);
    this.logger.log({
      event: 'reis.relations.disabled',
      correlationId: context.correlationId,
      relationships: entries.reduce((n, e) => n + e.relationShipIds.length, 0),
    });
  }
}
