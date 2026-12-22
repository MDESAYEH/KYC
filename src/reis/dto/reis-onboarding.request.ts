import { ReisCorporateItems } from './reis-corporate.items';
import { ReisIndividualItems } from './reis-individual.items';
import { ReisRelationEntry, ReisRelationReference } from './reis-relation.request';

/**
 * Body of POST /onboarding/v2/searchOnboardCustomer (confirmed by the working Postman):
 *
 *   TOP LEVEL : systemName, systemId, formId, relations
 *   `items`   : entity_type + all individual/corporate business fields
 *
 * The PLAN built by the transformer holds every relation with its data (ReisRelationEntry). What goes on the wire
 * since V1.6 is ReisCustomerCallRequest: the related parties are sent first, each in its own call, and the customer
 * call holds them by reference only (see reis-v16.ts).
 */
export interface ReisOnboardingRequest<
  TItems extends object = object,
  TRelation = ReisRelationEntry,
> {
  systemName: string;
  systemId: string;
  formId: number;
  items: TItems;
  relations: TRelation[];
}

/** formId 1. */
export type ReisIndividualOnboardingRequest = ReisOnboardingRequest<
  ReisIndividualItems,
  ReisRelationEntry
> & { formId: 1 };

/** formId 2. Wire shape derived from V1.2; verify with a real Corporate request in UAT. */
export type ReisCorporateOnboardingRequest = ReisOnboardingRequest<
  ReisCorporateItems,
  ReisRelationEntry
> & { formId: 2 };

/** V1.6 step 2 on the wire: the customer call, relations by reference only. */
export type ReisCustomerCallRequest = ReisOnboardingRequest<object, ReisRelationReference>;
