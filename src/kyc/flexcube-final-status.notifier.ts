import { FlexcubeUpdateStatus } from '../common/kyc-status';
import { IFlexcubeStatusUpdater } from '../flexcube/flexcube.interfaces';
import { KycCase } from '../persistence/kyc-case';
import { IKycCaseRepository } from '../persistence/persistence.interfaces';
import { ReisFinalStatus } from '../reis/reis-status';

/** Outcome of telling FLEXCUBE a REIS final decision. */
export interface FinalStatusPush {
  /** FLEXCUBE accepted the update. */
  applied: boolean;
  /** The case with the recorded outcome (flexcubeUpdateStatus APPLIED or FAILED). */
  kycCase: KycCase;
}

/**
 * Tells FLEXCUBE a REIS final decision (REIS_FINAL_STATUS of the case's exact revision) and records the outcome on
 * the case. Used after an immediate decision (CLEAN / REJECT onboarding answer) and after the first valid
 * /customerStatus callback. The REIS decision is already stored and is never lost: a failure only marks the FLEXCUBE
 * update FAILED, naming the error class, never its message.
 */
export class FlexcubeFinalStatusNotifier {
  constructor(
    private readonly updater: IFlexcubeStatusUpdater,
    private readonly cases: IKycCaseRepository,
  ) {}

  async push(kycCase: KycCase, finalStatus: ReisFinalStatus): Promise<FinalStatusPush> {
    try {
      await this.updater.updateStatus({
        kycRefNo: kycCase.kycRefNo,
        customerNo: kycCase.customerNo,
        finalStatus,
        seqNo: kycCase.seqNo,
        reisCustomerId: kycCase.reisCustomerId ?? undefined,
        idempotencyKey: `${kycCase.internalId}:${finalStatus}`,
      });
    } catch (error) {
      const failed = await this.cases.recordFlexcubeUpdateResult(kycCase.internalId, {
        status: FlexcubeUpdateStatus.FAILED,
        errorCode: 'FLEXCUBE_UPDATE_FAILED',
        errorMessage: `FLEXCUBE status update failed (${error instanceof Error ? error.name : 'Error'})`,
      });
      return { applied: false, kycCase: failed };
    }
    const applied = await this.cases.recordFlexcubeUpdateResult(kycCase.internalId, {
      status: FlexcubeUpdateStatus.APPLIED,
    });
    return { applied: true, kycCase: applied };
  }
}
