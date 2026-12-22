import { CanonicalKycCustomer, CanonicalRelatedPerson } from '../canonical';
import {
  ReisCorporateOnboardingRequest,
  ReisIndividualOnboardingRequest,
  ReisCustomerCallRequest,
  ReisOnboardingResponse,
  ReisRelationDisable,
  ReisRelationOnboardingRequest,
} from './dto';
import { ReisCallContext } from './transport/reis-http.transport';

/**
 * Obtains a FRESH token on every call (current working Postman behaviour). No caching.
 * The token must never be logged or persisted by callers.
 */
export interface IReisAuthClient {
  authenticate(context?: ReisCallContext): Promise<string>;
}
export const REIS_AUTH_CLIENT = Symbol('IReisAuthClient');

/**
 * Each call authenticates (fresh token), then POSTs with `x-auth-token`. Throws a ReisClientError subtype on any
 * failure; never retries (the trigger poller decides).
 *  - onboard: the customer (V1.6 step 2: its relations are references only);
 *  - onboardRelation: one related party (V1.6 step 1); success is HTTP 200, the body is not interpreted;
 *  - disableRelations: upsert-connexions-customer; success is HTTP 200.
 */
export interface IReisOnboardingClient {
  onboard(
    payload: ReisCustomerCallRequest,
    context?: ReisCallContext,
  ): Promise<ReisOnboardingResponse>;
  onboardRelation(payload: ReisRelationOnboardingRequest, context?: ReisCallContext): Promise<void>;
  disableRelations(entries: ReisRelationDisable[], context?: ReisCallContext): Promise<void>;
}
export const REIS_ONBOARDING_CLIENT = Symbol('IReisOnboardingClient');

/**
 * Canonical -> REIS onboarding envelope. Uses IReferenceMappingService; rejects unmapped values
 * and invalid input with typed errors, never guesses. `relations` defaults to the corporate
 * customer's relatedPersons (key persons); individual customers have none.
 */
export interface ICanonicalToReisTransformer {
  transform(
    customer: CanonicalKycCustomer,
    relations?: CanonicalRelatedPerson[],
  ): Promise<ReisIndividualOnboardingRequest | ReisCorporateOnboardingRequest>;
}
export const CANONICAL_TO_REIS_TRANSFORMER = Symbol('ICanonicalToReisTransformer');
