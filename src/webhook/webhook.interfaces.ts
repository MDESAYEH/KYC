/**
 * Inbound webhook authentication, selected by configuration (WEBHOOK_SECURITY_MODE). Agreed with
 * REIS (V1.4): bearer token (BearerWebhookSecurityStrategy). Other mechanisms (mTLS, IP allow-list,
 * ...) would implement this interface.
 */
export interface IWebhookSecurityStrategy {
  /** Return true if the request is allowed. Receives minimal request facts only. */
  authorize(request: {
    headers: Record<string, string | string[] | undefined>;
    remoteAddress?: string;
  }): Promise<boolean> | boolean;
}
export const WEBHOOK_SECURITY_STRATEGY = Symbol('IWebhookSecurityStrategy');
