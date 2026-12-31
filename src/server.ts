import { buildApp } from "./app.js";
import { CATEGORIES, ensureCategory } from "./categories.js";
import { createPool } from "./db.js";
import { readListings, syncListing, syncWords } from "./listings.js";
import { WEBHOOK_PATH } from "./shopify-webhook.js";
import { Shopify, shopifySettings } from "./shopify.js";
import { readSitePage, SITE_PAGES, syncSitePage } from "./site-pages.js";
import { startAdding } from "./new-product.js";
import { shopPassword } from "./shop-page.js";
import { ensureVideo, VIDEOS } from "./videos.js";
import { WhatsApp, whatsAppSettings } from "./whatsapp.js";
import { startWorker } from "./worker.js";

const pool = createPool();
const settings = shopifySettings();
const shopify = settings && new Shopify(settings);
// Stock sync changes the real store, so it stays off until it is switched on by name.
const syncOn = process.env.STOCK_SYNC === "on";
if (syncOn && !shopify) throw new Error("STOCK_SYNC is on, but the Shopify keys are missing");

const whatsApp = whatsAppSettings();
const password = shopPassword();
const worker = syncOn && shopify
  ? startWorker(pool, shopify, whatsApp && new WhatsApp(whatsApp))
  : undefined;
const listings = new Map<string, string>();
const categories = new Map<string, string>();
const pages = new Map<string, string>();
const videos = new Map<string, string>();
const PERMISSION_RETRY_MS = 60_000;
let orderAlerts = "setting_up";
let retry: NodeJS.Timeout | undefined;
let pagesRetry: NodeJS.Timeout | undefined;
const adding = worker && shopify && password
  ? startAdding(pool, shopify, { error: (error, message) => app.log.error(error, message) }, listings, undefined, worker.wake)
  : undefined;
const app = buildApp(pool, {
  logger: true,
  shopify,
  listings,
  categories,
  pages,
  videos,
  orderAlerts: () => orderAlerts,
  // Shop sales change the website count, so these work only while stock sync is on.
  shopPage: worker && password ? { password, onChanged: worker.wake, shopify, newProducts: adding } : undefined,
  whatsApp: worker && whatsApp && { settings: whatsApp, onSaved: worker.wake },
  webhook: worker && settings && {
    secret: settings.clientSecret,
    store: settings.store,
    onSaved: worker.wake,
  },
});
app.addHook("onClose", async () => {
  clearTimeout(retry);
  clearTimeout(pagesRetry);
  await worker?.stop();
  await adding?.idle();
  await pool.end();
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => void app.close());
}

await app.listen({ host: "0.0.0.0", port: Number(process.env.PORT ?? 3000) });

if (worker && shopify) {
  // Render sets this to the app's own public address.
  const address = process.env.RENDER_EXTERNAL_URL;
  if (!address) {
    orderAlerts = "failed";
    app.log.error("RENDER_EXTERNAL_URL is missing, so Shopify cannot send alerts");
  } else {
    const setUp = async () => {
      try {
        await shopify.subscribeToOrders(address + WEBHOOK_PATH);
        orderAlerts = "on";
      } catch (error) {
        // Shopify refuses order alerts until the owner allows the app to see order data.
        const reason = error instanceof Error ? error.message : "";
        orderAlerts = /protected/i.test(reason)
          ? "order_data_permission_needed"
          : /not approved|denied|permission/i.test(reason) ? "other_permission_needed" : "failed";
        shopify.renewToken();
        app.log.error(error, "Shopify order alerts could not be set up");
        retry = setTimeout(setUp, PERMISSION_RETRY_MS);
      }
    };
    void setUp();
  }
}

const websiteLocked = shopify
  ? await shopify.websiteIsLocked().catch((error: unknown) => {
      app.log.error(error, "Could not tell whether the website is locked");
      return false;
    })
  : false;

// A listing is saved in this folder only after the owner has approved it.
if (shopify) {
  try {
    for (const entry of await readListings("listings")) {
      const { code } = entry.listing;
      const { rowCount } = await pool.query("SELECT 1 FROM new_products WHERE code = $1", [code]);
      if (rowCount) {
        app.log.error(`${code} is already used by a product added on the shop page`);
        continue;
      }
      listings.set(code, "adding");
      try {
        const { state, problems } = await syncListing(pool, shopify, entry, websiteLocked);
        if (problems.length) app.log.error({ code, problems }, "The product in Shopify is not right");
        if (await syncWords(pool, shopify, entry.listing)) app.log.info(`New words written for ${code}`);
        const { revision } = entry.listing;
        listings.set(code, revision ? `${state}, words: ${revision}` : state);
      } catch (error) {
        app.log.error(error, `Listing ${code} could not be added`);
        listings.set(code, "failed");
      }
    }
  } catch (error) {
    app.log.error(error, "The listings could not be read");
  }
  const { rows } = await pool.query<{ code: string; state: string }>("SELECT code, state FROM new_products WHERE code IS NOT NULL");
  for (const { code, state } of rows) listings.set(code, state);
  // Carries on with anything a restart interrupted.
  adding?.wake();
}

if (shopify) {
  for (const category of CATEGORIES) {
    try {
      const { onWebsite, products } = await ensureCategory(shopify, category, websiteLocked);
      categories.set(category.handle, `${onWebsite ? "on_website" : "hidden"}, products: ${products}`);
    } catch (error) {
      app.log.error(error, `Category ${category.handle} could not be added`);
      categories.set(category.handle, "failed");
    }
  }
}

if (shopify) {
  const PAGE_PERMISSIONS = ["write_content", "write_legal_policies"];
  const setUpPages = async () => {
    try {
      const { missingScopes } = await shopify.checkConnection();
      const allowed = !missingScopes.some((s) => PAGE_PERMISSIONS.includes(s));
      for (const page of SITE_PAGES) {
        // A page's words are saved in this folder only after the owner has approved them.
        const body = await readSitePage("pages", page);
        if (!body) pages.set(page.name, "waiting_for_approval");
        else if (!allowed) pages.set(page.name, "permission_needed");
        else {
          try {
            await syncSitePage(pool, shopify, page, body);
            pages.set(page.name, "on_website");
          } catch (error) {
            app.log.error(error, `The page ${page.name} could not be written`);
            pages.set(page.name, "failed");
          }
        }
      }
      if (allowed) return;
    } catch (error) {
      app.log.error(error, "The information pages could not be checked");
    }
    shopify.renewToken();
    pagesRetry = setTimeout(setUpPages, PERMISSION_RETRY_MS);
  };
  await setUpPages();
}

if (shopify) {
  for (const filename of VIDEOS) {
    videos.set(filename, "adding");
    try {
      videos.set(filename, (await ensureVideo(shopify, "videos", filename)) ?? "still_preparing");
    } catch (error) {
      app.log.error(error, `The video ${filename} could not be added`);
      videos.set(filename, "failed");
    }
  }
}
