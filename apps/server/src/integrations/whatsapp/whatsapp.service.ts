import { env } from "../../config/env";

/**
 * WhatsApp Business Platform (Cloud API). Only template messages are sent: a
 * business may message a customer first only with a template Meta has approved,
 * whatever the 24-hour customer-service window. "Sent" here means Meta accepted
 * the message (it returns a message id); delivery and read receipts arrive later
 * by webhook, which this app doesn't subscribe to.
 */

export interface WhatsAppTemplateMessage {
  /** E.164 (+919876543210) or digits with country code. */
  to: string;
  template: string;
  language: string;
  /** Body parameters {{1}}..{{n}}, in order. */
  bodyParams: string[];
}

export interface WhatsAppResult {
  messageId: string | null;
}

/** temporary: worth retrying later (network, 5xx, rate limit). permanent: retrying won't help. */
export class WhatsAppError extends Error {
  constructor(
    message: string,
    public readonly temporary: boolean,
    public readonly code?: number | string,
  ) {
    super(message);
  }
}

export interface WhatsAppService {
  readonly provider: string;
  readonly configured: boolean;
  sendTemplate(msg: WhatsAppTemplateMessage): Promise<WhatsAppResult>;
}

/** Cloud API request body for a template message. Pure, so it can be unit tested. */
export function toCloudPayload(msg: WhatsAppTemplateMessage) {
  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: msg.to.replace(/[^\d]/g, ""),
    type: "template",
    template: {
      name: msg.template,
      language: { code: msg.language },
      components: msg.bodyParams.length ? [{ type: "body", parameters: msg.bodyParams.map((text) => ({ type: "text", text })) }] : [],
    },
  };
}

// Meta error codes that clear up on their own: throttling and temporary service trouble.
const TEMPORARY_CODES = new Set([1, 2, 4, 80007, 130429, 131000, 131016, 133004]);

/** Plain-language reason for common Cloud API errors; the raw code stays in the server log. */
function explain(code: number | undefined, fallback: string): string {
  switch (code) {
    case 190:
      return "WhatsApp access token expired or is invalid. Generate a new permanent token in Meta Business Manager.";
    case 131026:
      return "This number can't receive WhatsApp messages (not on WhatsApp, or an old app version).";
    case 132000:
    case 132012:
      return "The WhatsApp template's parameters don't match the approved template. Check the template has 7 body variables.";
    case 132001:
      return "The WhatsApp template doesn't exist in this language, or isn't approved yet.";
    case 132015:
    case 132016:
      return "The WhatsApp template is paused or disabled by Meta.";
    case 131047:
      return "WhatsApp refused a non-template message outside the 24-hour window.";
    case 131049:
      return "Meta chose not to deliver this message to keep engagement healthy. Try again later or send manually.";
    case 131051:
      return "Unsupported WhatsApp message type.";
    case 133010:
      return "The WhatsApp business number isn't registered with the Cloud API.";
    case 130429:
    case 80007:
      return "WhatsApp rate limit reached; will retry.";
    default:
      return fallback;
  }
}

export class CloudWhatsAppService implements WhatsAppService {
  readonly provider = "whatsapp-cloud";

  constructor(
    private token = env.WHATSAPP_ACCESS_TOKEN,
    private phoneNumberId = env.WHATSAPP_PHONE_NUMBER_ID,
    private version = env.WHATSAPP_API_VERSION,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  get configured() {
    return Boolean(this.token && this.phoneNumberId);
  }

  async sendTemplate(msg: WhatsAppTemplateMessage): Promise<WhatsAppResult> {
    if (!this.token || !this.phoneNumberId) throw new WhatsAppError("WhatsApp isn't configured", false);
    let res: Response;
    try {
      res = await this.fetchImpl(`https://graph.facebook.com/${this.version}/${this.phoneNumberId}/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
        body: JSON.stringify(toCloudPayload(msg)),
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new WhatsAppError("Couldn't reach WhatsApp; will retry.", true);
    }
    const data = (await res.json().catch(() => ({}))) as { messages?: Array<{ id?: string }>; error?: { message?: string; code?: number } };
    if (!res.ok || data.error) {
      const code = data.error?.code;
      const temporary = res.status >= 500 || res.status === 429 || (code !== undefined && TEMPORARY_CODES.has(code));
      // Never echo the token; Meta's own message is safe to keep.
      throw new WhatsAppError(explain(code, data.error?.message ? `WhatsApp: ${data.error.message}` : `WhatsApp returned ${res.status}`), temporary, code ?? res.status);
    }
    return { messageId: data.messages?.[0]?.id ?? null };
  }
}

export const whatsappService: WhatsAppService = new CloudWhatsAppService();
