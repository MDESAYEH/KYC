import {
  ReisCustomerCallRequest,
  ReisOnboardingRequest,
  ReisRelationDisable,
  ReisRelationEntry,
  ReisRelationOnboardingRequest,
} from './dto';
import { ReisRelationshipId } from './dto/reis-relation.request';

/**
 * REIS V1.6 (21/12/2026): a customer with related parties is sent in two steps.
 *   1. one searchOnboardCustomer call per related party (formId 3 / 4, its own systemId);
 *   2. the customer, whose `relations` hold references only: systemName, systemId, relationshipId, items {}.
 * The inline V1.5 shape (full relation data inside the customer call) is obsolete and never sent.
 *
 * The adapter still BUILDS one plan per submission (the customer plus its related parties with their data and
 * relationshipIds, the shape the transformer has always produced). The plan is what the staging REQUEST column keeps:
 * it is compared with the next revision (an unchanged R is not sent) and tells which relationships were removed.
 * This module turns a plan into the V1.6 calls. Pure: no I/O.
 */
export interface ReisV16Calls {
  /** step 1, in the plan's order */
  relations: ReisRelationOnboardingRequest[];
  /** step 2 */
  customer: ReisCustomerCallRequest;
}

export function toV16Calls(plan: ReisOnboardingRequest): ReisV16Calls {
  const entries = plan.relations as ReisRelationEntry[];
  return {
    // an existing REIS customer (SC-016) has no party call: only the reference below
    relations: entries
      .filter((r) => !('existingCustomer' in r && r.existingCustomer === true))
      .map((r) => ({
        systemName: r.systemName,
        systemId: r.systemId,
        formId: r.formId,
        items: r.items as ReisRelationOnboardingRequest['items'],
      })),
    customer: {
      systemName: plan.systemName,
      systemId: plan.systemId,
      formId: plan.formId,
      items: plan.items,
      relations: entries.map((r) => ({
        systemName: r.systemName,
        systemId: r.systemId,
        relationshipId: r.relationshipId,
        items: {},
      })),
    },
  };
}

/** The relationships of a plan: related systemId -> its relationship ids. */
function relationshipsOf(plan: unknown): Map<string, Set<number>> | null {
  if (typeof plan !== 'object' || plan === null) return null;
  const relations = (plan as { relations?: unknown }).relations;
  if (!Array.isArray(relations)) return null;
  const out = new Map<string, Set<number>>();
  for (const r of relations) {
    const systemId = (r as { systemId?: unknown })?.systemId;
    const id = (r as { relationshipId?: unknown })?.relationshipId;
    if (typeof systemId !== 'string' || typeof id !== 'number') return null;
    const ids = out.get(systemId) ?? new Set<number>();
    ids.add(id);
    out.set(systemId, ids);
  }
  return out;
}

const textOr = (value: unknown, fallback: string): string =>
  typeof value === 'string' && value !== '' ? value : fallback;

export type RemovedRelations =
  | { kind: 'NONE' }
  | { kind: 'REMOVED'; disable: ReisRelationDisable[] }
  /** the previous request could not be read: nothing is guessed, a person decides */
  | { kind: 'UNREADABLE' };

/**
 * Relationships of the previous answered revision that the new one no longer holds: a related party removed, or one
 * of its relationship types removed. Vneuron (22/12/2026): disable first, then send the new revision without it.
 * relationEndDate is the removal date in FLEXCUBE (PROVISIONAL: the date of the new revision until FLEXCUBE says
 * where it stores the removal date).
 * The owner and the related party keep the systemId the previous revision sent (an identifier rule may have changed
 * since). Their systemName is always the current one: REIS matches it case-sensitively, and every customer in REIS is
 * stored as "FLEXCUBE" (Vneuron aligned the UAT customers created as "Flexcube" on 23/12/2026; the production stock
 * was imported as "FLEXCUBE").
 */
export function removedRelations(
  previousPlanJson: string | undefined,
  current: ReisOnboardingRequest,
  relationEndDate: string,
): RemovedRelations {
  if (previousPlanJson === undefined) return { kind: 'NONE' };
  let previous: unknown;
  try {
    previous = JSON.parse(previousPlanJson);
  } catch {
    return { kind: 'UNREADABLE' };
  }
  const before = relationshipsOf(previous);
  const now = relationshipsOf(current);
  if (before === null || now === null) return { kind: 'UNREADABLE' };
  const prev = previous as { systemId?: unknown };
  const systemName = current.systemName;
  const ownerSystemId = textOr(prev.systemId, current.systemId);
  const disable: ReisRelationDisable[] = [];
  for (const [relatedSystemId, ids] of before) {
    const kept = now.get(relatedSystemId);
    const gone = [...ids].filter((id) => !kept?.has(id)).sort((a, b) => a - b);
    if (gone.length === 0) continue;
    disable.push({
      comment: 'Disable relation from FLEXCUBE system',
      ownerSystemId,
      ownerSystemName: systemName,
      relatedSystemId,
      relatedSystemName: systemName,
      relationEndDate,
      relationShipIds: gone as ReisRelationshipId[],
    });
  }
  return disable.length > 0 ? { kind: 'REMOVED', disable } : { kind: 'NONE' };
}

/** Local calendar date YYYY-MM-DD (the server runs on Libya time). */
export function localDate(at: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}
