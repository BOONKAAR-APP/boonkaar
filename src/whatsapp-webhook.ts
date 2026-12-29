import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import type { WhatsAppSettings } from "./whatsapp.js";

export const WHATSAPP_PATH = "/webhooks/whatsapp";

export interface WhatsAppWebhookOptions {
  settings: WhatsAppSettings;
  /** Called after a message is saved, so work starts at once. */
  onSaved: () => void;
}

export interface OwnerMessage {
  id: string;
  /** Missing when Meta hides the number. Such a message is never treated as the owner's. */
  from?: string;
  type: string;
  text?: { body: string };
  interactive?: { button_reply?: { id: string } };
}

interface Payload {
  entry?: { changes?: { field: string; value?: { metadata?: { phone_number_id?: string }; messages?: OwnerMessage[] } }[] }[];
}

function same(given: string, expected: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function registerWhatsAppWebhook(
  app: FastifyInstance,
  pool: pg.Pool,
  { settings, onSaved }: WhatsAppWebhookOptions,
): void {
  app.register(async (scope) => {
    // The signature covers the exact bytes sent, so the body must not be parsed first.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) => done(null, body));

    // Meta opens this once, when the address is first entered on its page.
    scope.get(WHATSAPP_PATH, async (request, reply) => {
      const query = request.query as Record<string, unknown>;
      const token = query["hub.verify_token"];
      if (query["hub.mode"] !== "subscribe" || typeof token !== "string" || !same(token, settings.verifyToken)) {
        return reply.code(403).send();
      }
      return reply.type("text/plain").send(String(query["hub.challenge"] ?? ""));
    });

    scope.post(WHATSAPP_PATH, async (request, reply) => {
      const body = request.body;
      const signature = request.headers["x-hub-signature-256"];
      if (!Buffer.isBuffer(body) || typeof signature !== "string") return reply.code(401).send();
      const expected = `sha256=${createHmac("sha256", settings.appSecret).update(body).digest("hex")}`;
      if (!same(signature, expected)) return reply.code(401).send();

      const payload = JSON.parse(body.toString("utf8")) as Payload;
      const messages = (payload.entry ?? [])
        .flatMap((entry) => entry.changes ?? [])
        .filter((c) => c.field === "messages" && c.value?.metadata?.phone_number_id === settings.phoneNumberId)
        .flatMap((c) => c.value?.messages ?? [])
        .filter((m) => m.from === settings.ownerNumber);
      for (const message of messages) {
        await pool.query(
          "INSERT INTO whatsapp_messages (message_id, message) VALUES ($1, $2) ON CONFLICT (message_id) DO NOTHING",
          [message.id, JSON.stringify(message)],
        );
      }
      if (messages.length) onSaved();
      return reply.code(200).send();
    });
  });
}
