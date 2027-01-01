import { Resend } from "resend";
import type { EmailTransport, SendParams, SendResult, ProviderHealth } from "./transport";

const RETRYABLE_CODES = new Set(["rate_limit_exceeded", "internal_server_error"]);

export class ResendTransport implements EmailTransport {
  readonly id = "resend";
  readonly maxBatchSize = 100;
  private client: Resend;

  constructor(private apiKey: string) {
    this.client = new Resend(apiKey);
  }

  async send(params: SendParams): Promise<SendResult> {
    try {
      let headers = params.headers;
      if (params.listUnsubscribe) {
        // Recipient-specific headers must win even if a custom key uses different casing.
        headers = Object.fromEntries(
          Object.entries(headers ?? {}).filter(([key]) => !/^list-unsubscribe(-post)?$/i.test(key))
        );
        headers["List-Unsubscribe"] = `<${params.listUnsubscribe}>`;
        headers["List-Unsubscribe-Post"] = "List-Unsubscribe=One-Click";
      }

      const result = await this.client.emails.send({
        from: params.fromName ? `${params.fromName} <${params.from}>` : params.from,
        to: [params.to],
        subject: params.subject,
        html: params.html || undefined,
        text: params.text,
        replyTo: params.replyTo,
        headers,
      } as any, params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : undefined);

      if (result.error) {
        // The SDK returns application_error on network failure or unreadable
        // responses. Only keyed sends can retry without switching providers.
        const status = result.error.statusCode;
        const uncertain = Boolean(params.idempotencyKey) && result.error.name === "application_error"
          && (!status || status === 408 || status >= 500);
        return {
          success: false,
          statusCode: result.error.statusCode || 0,
          error: {
            code: uncertain ? "NETWORK_ERROR" : RETRYABLE_CODES.has(result.error.name) ? "RATE_LIMITED" : "PROVIDER_ERROR",
            message: result.error.message,
            retryable: uncertain || RETRYABLE_CODES.has(result.error.name),
          },
        };
      }

      return { success: true, messageId: result.data?.id || undefined };
    } catch (err: any) {
      return {
        success: false,
        error: { code: "NETWORK_ERROR", message: err?.message || "Connection failed", retryable: true },
      };
    }
  }

  async health(): Promise<ProviderHealth> {
    const start = Date.now();
    try {
      const res = await fetch("https://api.resend.com/emails?limit=1", {
        headers: { Authorization: `Bearer ${this.apiKey}` },
      });
      return {
        healthy: res.ok,
        lastChecked: Date.now(),
        latencyMs: Date.now() - start,
        lastError: res.ok ? undefined : `HTTP ${res.status}`,
      };
    } catch (e: any) {
      return {
        healthy: false,
        lastChecked: Date.now(),
        latencyMs: Date.now() - start,
        lastError: e?.message || "Connection failed",
      };
    }
  }
}
