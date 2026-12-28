import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type pg from "pg";

export const WEBHOOK_PATH = "/webhooks/shopify";

export interface WebhookOptions {
  /** The app's client secret, which Shopify uses to sign each alert. */
  secret: string;
  store: string;
  /** Called after an alert is saved, so work starts at once. */
  onSaved: () => void;
}

export function isFromShopify(body: Buffer, signature: string, secret: string): boolean {
  const expected = createHmac("sha256", secret).update(body).digest();
  const given = Buffer.from(signature, "base64");
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Shopify allows five seconds for an answer and may send the same alert again,
 * so this only checks and saves it. The worker does the rest.
 */
export function registerShopifyWebhook(
  app: FastifyInstance,
  pool: pg.Pool,
  { secret, store, onSaved }: WebhookOptions,
): void {
  app.register(async (scope) => {
    // The signature covers the exact bytes sent, so the body must not be parsed first.
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) =>
      done(null, body),
    );
    scope.post(WEBHOOK_PATH, async (request, reply) => {
      const header = (name: string) => {
        const value = request.headers[name];
        return typeof value === "string" ? value : "";
      };
      const body = request.body;
      if (
        !Buffer.isBuffer(body) ||
        !isFromShopify(body, header("x-shopify-hmac-sha256"), secret) ||
        header("x-shopify-shop-domain") !== `${store}.myshopify.com`
      ) {
        return reply.code(401).send();
      }
      const webhookId = header("x-shopify-webhook-id");
      const topic = header("x-shopify-topic");
      if (!webhookId || !topic) return reply.code(400).send();

      await pool.query(
        `INSERT INTO incoming_events (webhook_id, topic, payload) VALUES ($1, $2, $3)
         ON CONFLICT (webhook_id) DO NOTHING`,
        [webhookId, topic, body.toString("utf8")],
      );
      onSaved();
      return reply.code(200).send();
    });
  });
}
