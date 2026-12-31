import Fastify, { type FastifyInstance } from "fastify";
import type pg from "pg";
import { checkProducts } from "./check-products.js";
import { colourGroups } from "./colours.js";
import { stockCheck } from "./compare.js";
import { registerShopifyWebhook, type WebhookOptions } from "./shopify-webhook.js";
import { type Shopify, ShopifyError } from "./shopify.js";
import { registerShopPage, type ShopPageOptions } from "./shop-page.js";
import { registerWhatsAppWebhook, type WhatsAppWebhookOptions } from "./whatsapp-webhook.js";

const SHOPIFY_CHECK_EVERY_MS = 60_000;

const page = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <title>Boonkaar system</title>
  <style>
    body { font: 18px/1.5 system-ui, sans-serif; margin: 15vh auto; max-width: 30rem; padding: 0 1rem; }
  </style>
</head>
<body><h1>Boonkaar system</h1><p>The app is running.</p></body>
</html>`;

interface AppOptions {
  logger?: boolean;
  /** Left out until the store's keys have been added. */
  shopify?: Shopify;
  /** Left out until stock sync is switched on. */
  webhook?: WebhookOptions;
  /** Left out until the owner has chosen a password for it. */
  shopPage?: ShopPageOptions;
  /** Left out until the WhatsApp keys have been added. */
  whatsApp?: WhatsAppWebhookOptions;
  /** How adding each approved listing went, by product code. Filled in while the app runs. */
  listings?: ReadonlyMap<string, string>;
  /** The same for each website category, by handle. */
  categories?: ReadonlyMap<string, string>;
  /** The same for each information page, by name. */
  pages?: ReadonlyMap<string, string>;
  videos?: ReadonlyMap<string, string>;
  /** Whether Shopify agreed to send order alerts. Only used while stock sync is on. */
  orderAlerts?: () => string;
}

export function buildApp(pool: pg.Pool, options: AppOptions = {}): FastifyInstance {
  const app = Fastify({ logger: options.logger ?? false });

  app.get("/", (_request, reply) => reply.type("text/html; charset=utf-8").send(page));

  app.get("/health", async (request, reply) => {
    try {
      await pool.query("SELECT 1");
      return { status: "ok" };
    } catch (error) {
      request.log.error(error, "Database check failed");
      return reply.code(503).send({ status: "database_unavailable" });
    }
  });

  // Anyone can open this, so it says only whether things work. Details go to the log.
  let lastStockCheck: { at: number; result: Promise<string> } | undefined;
  let lastProductCheck: { at: number; result: Promise<unknown> } | undefined;
  let lastCheck: { at: number; result: Promise<string> } | undefined;
  app.get("/status", async (request) => {
    const { shopify } = options;
    // Render sets the commit, so this shows which version of the app is really answering.
    const version = process.env.RENDER_GIT_COMMIT?.slice(0, 7);
    const rest = {
      ...(version && { version }),
      shopPage: options.shopPage ? "on" : "needs_password",
      whatsApp: options.whatsApp ? "keys_added" : "not_set_up",
      stockSync: options.webhook ? "on" : "off",
      listings: Object.fromEntries(options.listings ?? []),
      categories: Object.fromEntries(options.categories ?? []),
      pages: Object.fromEntries(options.pages ?? []),
      videos: Object.fromEntries(options.videos ?? []),
    };
    if (!shopify) return { shopify: "not_set_up", ...rest };
    if (options.webhook && (!lastStockCheck || Date.now() - lastStockCheck.at > SHOPIFY_CHECK_EVERY_MS)) {
      const result = stockCheck(pool, shopify).catch((error: unknown) => {
        request.log.error(error, "Stock check failed");
        return "failed";
      });
      lastStockCheck = { at: Date.now(), result };
    }
    if (options.webhook && (!lastProductCheck || Date.now() - lastProductCheck.at > SHOPIFY_CHECK_EVERY_MS)) {
      // Says only what kind of thing looks unusual, never a price.
      const result = checkProducts(pool, shopify).then(
        (all) => Object.fromEntries(all.map((p) => [p.code, p.warnings.join(", ") || "looks_right"])),
        (error: unknown) => {
          request.log.error(error, "The products could not be checked");
          return "failed";
        },
      );
      lastProductCheck = { at: Date.now(), result };
    }
    const sync = options.webhook && {
      orderAlerts: options.orderAlerts?.() ?? "unknown",
      stock: await lastStockCheck?.result,
      products: await lastProductCheck?.result,
      colours: await colourGroups(pool),
    };
    if (!lastCheck || Date.now() - lastCheck.at > SHOPIFY_CHECK_EVERY_MS) {
      const result = shopify.checkConnection().then(
        ({ missingScopes }) => {
          if (missingScopes.length === 0) return "connected";
          request.log.warn({ missingScopes }, "Shopify permissions are missing");
          return "permissions_missing";
        },
        (error: unknown) => {
          request.log.error(error, "Shopify check failed");
          return (error instanceof ShopifyError && error.keyProblem) || "failed";
        },
      );
      lastCheck = { at: Date.now(), result };
    }
    return { shopify: await lastCheck.result, ...rest, ...sync };
  });

  if (options.webhook) registerShopifyWebhook(app, pool, options.webhook);
  if (options.shopPage) registerShopPage(app, pool, options.shopPage);
  if (options.whatsApp) registerWhatsAppWebhook(app, pool, options.whatsApp);

  return app;
}
