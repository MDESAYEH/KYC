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
and 2). In a related party call (formId 3 and 4) it is the relationship as FLEXCUBE names it, in lower case (`owner`, `ceo`,
`beneficiar`...; REIS accepts lower case only), which REIS shows as the Relationship type (Vneuron 23/12/2026; the document's `"beneficial"` was
replaced). The references in the customer's `relations` keep `items: {}`. It is part of the stored plan, so the first
revision built after the deployment differs from the one stored before it: an `R` is sent once even with unchanged
data, and a refused request (`E`) is checked again once. One person twice in the same company (two key person rows
with the same identifier) is refused before REIS, as before.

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

## Open

- Relationship start date: none is sent, so REIS sets the time of each update (Vneuron 23/12/2026: it depends on the
  payload). The V1.6 field and its FLEXCUBE source are to be confirmed (Vneuron, Abhilash).
- Ended relationships must stay listed with their end date (Vneuron 23/12/2026); on UAT the ended one of customer 396
  was no longer listed after the next update: to check with Vneuron.

- A related party that is already a customer in REIS (reference only, no step 2 call): not used, owners have no CIF.
