import { FlexcubeCustomerRequest } from '../flexcube/dto/flexcube-customer.request';
import { KycSubmissionResult } from './kyc-submission.result';

export interface SubmitOptions {
  /** Staging SEQ_NO of the submission (first = STTM_CUSTOMER.MOD_NO). A higher one than stored is a revaluation. */
  seqNo: number;
  /**
   * The request REIS last answered for this KYC (staging REQUEST of the latest S row below this SEQ_NO), when there is
   * one. V1.6: the relationships it held and this one no longer holds are ended in REIS before the new revision.
   */
  previousRequest?: string;
}

/**
 * Takes one FLEXCUBE request through mapper -> transformer -> persistence -> REIS onboarding. Returns a typed
 * result for the expected outcomes and throws only for unexpected infrastructure errors.
 */
export interface IKycWorkflow {
  submit(request: FlexcubeCustomerRequest, options: SubmitOptions): Promise<KycSubmissionResult>;
  /** The REIS request the submission would send (mapping + transformation only, nothing stored or sent). */
  preview(request: FlexcubeCustomerRequest): Promise<object>;
  /** REIS' onboarding answer kept on the local case of this revision, or null. */
  storedAnswer(kycRefNo: string, seqNo: number): Promise<object | null>;
}
