const API = "https://graph.facebook.com/v26.0";
const TIMEOUT_MS = 15_000;
/** WhatsApp allows free-form messages only for 24 hours after the person last wrote. */
const WINDOW_CLOSED = 131047;

export interface WhatsAppSettings {
  token: string;
  /** Meta's ID for the business number, not the number itself. */
  phoneNumberId: string;
  /** Signs every alert from Meta. */
  appSecret: string;
  /** A word we choose, which Meta repeats when it first connects. */
  verifyToken: string;
  /** The only number that may give instructions, as digits with the country code. */
  ownerNumber: string;
}

/** Returns nothing until every key has been added. */
export function whatsAppSettings(env = process.env): WhatsAppSettings | undefined {
  const token = env.WHATSAPP_TOKEN?.trim();
  const phoneNumberId = env.WHATSAPP_PHONE_NUMBER_ID?.trim();
  const appSecret = env.WHATSAPP_APP_SECRET?.trim();
  const verifyToken = env.WHATSAPP_VERIFY_TOKEN?.trim();
  const ownerNumber = env.OWNER_WHATSAPP_NUMBER?.replace(/\D/g, "");
  if (!token || !phoneNumberId || !appSecret || !verifyToken || !ownerNumber) return undefined;
  // A 10-digit Indian mobile number typed without its country code.
  const withCountry = ownerNumber.length === 10 ? `91${ownerNumber}` : ownerNumber;
  return { token, phoneNumberId, appSecret, verifyToken, ownerNumber: withCountry };
}

export interface Button {
  id: string;
  /** At most 20 characters. */
  title: string;
}

export class WhatsAppError extends Error {
  override name = "WhatsAppError";
  constructor(message: string, readonly windowClosed = false) {
    super(message);
  }
}

/** Sends messages to the owner. */
export class WhatsApp {
  readonly #settings: WhatsAppSettings;
  readonly #fetch: typeof fetch;

  constructor(settings: WhatsAppSettings, fetcher: typeof fetch = fetch) {
    this.#settings = settings;
    this.#fetch = fetcher;
  }

  async send(text: string, buttons: Button[] = []): Promise<void> {
    const { token, phoneNumberId, ownerNumber } = this.#settings;
    const content = buttons.length
      ? {
          type: "interactive",
          interactive: {
            type: "button",
            body: { text },
            action: { buttons: buttons.map((reply) => ({ type: "reply", reply })) },
          },
        }
      : { type: "text", text: { body: text } };
    const response = await this.#fetch(`${API}/${phoneNumberId}/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        messaging_product: "whatsapp", recipient_type: "individual", to: ownerNumber, ...content,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.ok) return;
    const { error } = (await response.json().catch(() => ({}))) as { error?: { code?: number; message?: string } };
    throw new WhatsAppError(
      `WhatsApp refused a message (${error?.code ?? response.status}): ${error?.message ?? "no reason given"}`,
      error?.code === WINDOW_CLOSED,
    );
  }
}
