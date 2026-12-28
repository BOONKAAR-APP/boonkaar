import { buildApp } from "./app.js";
import { createPool } from "./db.js";
import { WEBHOOK_PATH } from "./shopify-webhook.js";
import { Shopify, shopifySettings } from "./shopify.js";
import { startWorker } from "./worker.js";

const pool = createPool();
const settings = shopifySettings();
const shopify = settings && new Shopify(settings);
// Stock sync changes the real store, so it stays off until it is switched on by name.
const syncOn = process.env.STOCK_SYNC === "on";
if (syncOn && !shopify) throw new Error("STOCK_SYNC is on, but the Shopify keys are missing");

const worker = syncOn && shopify ? startWorker(pool, shopify) : undefined;
const app = buildApp(pool, {
  logger: true,
  shopify,
  webhook: worker && settings && {
    secret: settings.clientSecret,
    store: settings.store,
    onSaved: worker.wake,
  },
});
app.addHook("onClose", async () => {
  await worker?.stop();
  await pool.end();
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void app.close());
}

await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? 3000) });

if (worker && shopify) {
  // Render sets this to the app's own public address.
  const address = process.env.RENDER_EXTERNAL_URL;
  if (!address) app.log.error("RENDER_EXTERNAL_URL is missing, so Shopify cannot send alerts");
  else {
    shopify.subscribeToOrders(address + WEBHOOK_PATH).then(
      () => app.log.info("Shopify order alerts are set up"),
      (error: unknown) => app.log.error(error, "Shopify order alerts could not be set up"),
    );
  }
}
