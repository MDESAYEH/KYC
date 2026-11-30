import { ReisOnboardingStatus } from '../reis-status';

/**
 * Validated result of searchOnboardCustomer. Only fields evidenced by the V1.2 documentation
 * and the working Postman collection are modelled (status, reisId, riskCalculationId,
 * errorMessage) plus `instruction` from the FLEXCUBE integration document. Wire types for the
 * ids are kept as received (string or number). Undocumented fields are dropped, not modelled.
 *
 * A recognized status is always returned as this type, also when `errorMessage` is present
 * (e.g. REJECT with a reason): it is response data, not a failure. ReisApplicationError is
 * reserved for a future REIS contract and is not raised (see parseOnboardingResponse).
 */
export interface ReisOnboardingResponse {
  status: ReisOnboardingStatus;
  riskCalculationId?: string | number | null;
  reisId?: string | number | null;
  instruction?: string | null;
  errorMessage?: string | null;
}
