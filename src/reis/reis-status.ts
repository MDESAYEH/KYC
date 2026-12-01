/** Initial status returned by REIS searchOnboardCustomer (V1.2). */
export enum ReisOnboardingStatus {
  CLEAN = 'CLEAN',
  PENDING = 'PENDING',
  REJECT = 'REJECT',
}

/** Final status sent by REIS to POST /customerStatus after a PENDING workflow completes. */
export enum ReisFinalStatus {
  CUSTOMER = 'CUSTOMER',
  BLOCKED = 'BLOCKED',
}

/**
 * Onboarding answers that are final at once (Reis 03/11/2026: no /customerStatus callback follows): CLEAN is a
 * CUSTOMER decision, REJECT a BLOCKED one. PENDING is finished by the callback.
 */
export const IMMEDIATE_FINAL_STATUS: Readonly<
  Partial<Record<ReisOnboardingStatus, ReisFinalStatus>>
> = {
  [ReisOnboardingStatus.CLEAN]: ReisFinalStatus.CUSTOMER,
  [ReisOnboardingStatus.REJECT]: ReisFinalStatus.BLOCKED,
};
