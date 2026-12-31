import assert from "node:assert/strict";
import { test } from "node:test";
import type pg from "pg";
import { buildApp } from "../src/app.js";
import { REQUIRED_SCOPES, Shopify, ShopifyError, shopifySettings } from "../src/shopify.js";

const settings = { store: "my-store", clientId: "id", clientSecret: "very-secret" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** Stands in for Shopify: hands out numbered tokens and answers queries with `answer`. */
function fakeShopify(answer: (token: string) => Response, expiresIn = 86_399) {
  const calls: string[] = [];
  let tokens = 0;
  const fetcher = (async (url: string, init: RequestInit) => {
    if (url.endsWith("/oauth/access_token")) {
      calls.push("token");
      assert.equal((init.body as URLSearchParams).get("grant_type"), "client_credentials");
      return json({ access_token: `t${++tokens}`, expires_in: expiresIn });
    }
    assert.match(url, /^https:\/\/my-store\.myshopify\.com\/admin\/api\/\d{4}-\d{2}\/graphql\.json$/);
    calls.push("query");
    return answer((init.headers as Record<string, string>)["X-Shopify-Access-Token"]!);
  }) as unknown as typeof fetch;
  return { calls, shopify: new Shopify(settings, fetcher) };
}

const shop = (scopes: readonly string[]) =>
  json({ data: {
    shop: { name: "Boonkaar" },
    currentAppInstallation: { accessScopes: scopes.map((handle) => ({ handle })) },
  } });

test("one token is reused, also by requests that arrive together", async () => {
  const { calls, shopify } = fakeShopify(() => json({ data: { ok: true } }));
  await shopify.query("{ ok }");
  await Promise.all([shopify.query("{ ok }"), shopify.query("{ ok }")]);
  assert.equal(calls.filter((c) => c === "token").length, 1);
});

test("an expired token is renewed", async () => {
  const { calls, shopify } = fakeShopify(() => json({ data: { ok: true } }), 60);
  await shopify.query("{ ok }");
  await shopify.query("{ ok }");
  assert.deepEqual(calls, ["token", "query", "token", "query"]);
});

test("a cancelled token is replaced once, not forever", async () => {
  const good = fakeShopify((t) => (t === "t1" ? json({}, 401) : json({ data: { ok: true } })));
  assert.deepEqual(await good.shopify.query("{ ok }"), { ok: true });
  const bad = fakeShopify(() => json({}, 401));
  await assert.rejects(bad.shopify.query("{ ok }"), /HTTP 401/);
  assert.equal(bad.calls.length, 4);
});

test("Shopify's own error is reported", async () => {
  const { shopify } = fakeShopify(() => json({ errors: [{ message: "Access denied" }] }));
  await assert.rejects(shopify.query("{ ok }"), /Access denied/);
});

test("rejected keys give a clear reason without showing the secret, then can recover", async () => {
  let reject = true;
  const shopify = new Shopify(settings, (async (url: string) => {
    if (!url.endsWith("access_token")) return json({ data: { ok: true } });
    return reject
      ? new Response("Oauth error app_not_installed: very-secret", { status: 400 })
      : json({ access_token: "t", expires_in: 86_399 });
  }) as unknown as typeof fetch);
  await assert.rejects(shopify.query("{ ok }"), (error: Error) => {
    assert.ok(error instanceof ShopifyError);
    assert.match(error.message, /app_not_installed$/);
    return true;
  });
  reject = false;
  assert.deepEqual(await shopify.query("{ ok }"), { ok: true });
});

test("missing permissions are found, and write permission covers read", async () => {
  const some = fakeShopify(() => shop(["write_products", "write_inventory"]));
  const { missingScopes } = await some.shopify.checkConnection();
  assert.ok(!missingScopes.includes("read_products"));
  assert.ok(missingScopes.includes("read_orders"));
  const all = fakeShopify(() => shop(REQUIRED_SCOPES));
  assert.deepEqual((await all.shopify.checkConnection()).missingScopes, []);
});

test("settings are ignored until complete, and a full address is refused", () => {
  const env = { SHOPIFY_STORE: "my-store", SHOPIFY_CLIENT_ID: "id" };
  assert.equal(shopifySettings(env), undefined);
  assert.deepEqual(shopifySettings({ ...env, SHOPIFY_CLIENT_SECRET: " s \n" }), {
    store: "my-store", clientId: "id", clientSecret: "s",
  });
  assert.throws(
    () => shopifySettings({ ...env, SHOPIFY_STORE: "a.b/c", SHOPIFY_CLIENT_SECRET: "s" }),
    ShopifyError,
  );
});

test("the status address reports each state and does not call Shopify every time", async () => {
  const pool = {} as pg.Pool;
  const status = async (shopify?: Shopify) =>
    (await buildApp(pool, { shopify }).inject("/status")).json().shopify;
  assert.deepEqual(await status(), "not_set_up");
  assert.deepEqual(await status(fakeShopify(() => json({}, 500)).shopify), "failed");
  assert.deepEqual(await status(fakeShopify(() => shop([])).shopify), "permissions_missing");
  const notInstalled = (async () =>
    new Response("app_not_installed", { status: 400 })) as unknown as typeof fetch;
  assert.deepEqual(await status(new Shopify(settings, notInstalled)), "app_not_installed");

  const { calls, shopify } = fakeShopify(() => shop(REQUIRED_SCOPES));
  const app = buildApp(pool, { shopify });
  for (let i = 0; i < 3; i++) {
    assert.deepEqual((await app.inject("/status")).json(), { shopify: "connected", shopPage: "needs_password", whatsApp: "not_set_up", stockSync: "off", listings: {}, categories: {}, pages: {}, videos: {} });
  }
  assert.deepEqual(calls, ["token", "query"]);
});
