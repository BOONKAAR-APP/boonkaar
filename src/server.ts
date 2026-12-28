import { buildApp } from "./app.js";
import { createPool } from "./db.js";
import { Shopify, shopifySettings } from "./shopify.js";

const pool = createPool();
const settings = shopifySettings();
const app = buildApp(pool, {
  logger: true,
  shopify: settings && new Shopify(settings),
});
app.addHook("onClose", () => pool.end());

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void app.close());
}

await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? 3000) });
