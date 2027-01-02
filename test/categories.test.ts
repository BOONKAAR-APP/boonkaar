import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { CATEGORIES, ensureCategory } from "../src/categories.js";
import { readListings } from "../src/listings.js";
import { Shopify } from "../src/shopify.js";

function fakeShopify(home: Response = new Response(null, { status: 302, headers: { location: "https://s.myshopify.com/password" } })) {
  const saved = new Map<string, { id: string; tags: string[]; onWebsite: boolean }>();
  let created = 0;
  const shopify = new Shopify({ store: "s", clientId: "id", clientSecret: "x" }, (async (url: string, init: RequestInit) => {
    const json = (data: unknown) => new Response(JSON.stringify({ data }));
    if (url === "https://s.myshopify.com/") return home;
    if (url.endsWith("access_token")) return new Response(JSON.stringify({ access_token: "t", expires_in: 86_399 }));
    const { query, variables: v } = JSON.parse(init.body as string);
    if (query.startsWith("{ publications")) {
      return json({ publications: { nodes: [{ id: "shop", name: "Shop" }, { id: "web", name: "Online Store" }] } });
    }
    if (query.startsWith("mutation AddCategory")) {
      created++;
      const { handle, sources } = v.collection;
      saved.set(handle, { id: handle, onWebsite: false, tags: sources[0].source.inclusion.conditions[0].productTag.values });
      return json({ result: { userErrors: [] } });
    }
    if (query.startsWith("mutation PutOnWebsite")) {
      assert.deepEqual(v.input, [{ publicationId: "web" }]);
      saved.get(v.id)!.onWebsite = true;
      return json({ result: { userErrors: [] } });
    }
    const c = saved.get(v.identifier.handle);
    return json({ collection: c ? { id: c.id, onWebsite: c.onWebsite, productsCount: { count: 1 } } : null });
  }) as unknown as typeof fetch);
  return { shopify, saved, created: () => created };
}
const kurtis = CATEGORIES[0]!;
const noWait = async () => {};

test("a missing category is added once and shown only on the locked website", async () => {
  const { shopify, created } = fakeShopify();
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await ensureCategory(shopify, kurtis, true, noWait), { onWebsite: true, products: 1 });
  }
  assert.equal(created(), 1);
});

test("a category stays hidden when customers can already open the website", async () => {
  const { shopify } = fakeShopify();
  assert.equal((await ensureCategory(shopify, kurtis, false, noWait)).onWebsite, false);
});

test("only the password page counts as locked", async () => {
  const to = (location: string) => new Response(null, { status: 301, headers: { location } });
  assert.equal(await fakeShopify().shopify.websiteIsLocked(), true);
  assert.equal(await fakeShopify(new Response("home")).shopify.websiteIsLocked(), false);
  assert.equal(await fakeShopify(to("https://boonkaar.in/")).shopify.websiteIsLocked(), false);
});

test("the theme links to every category, and every listing belongs to one", async () => {
  const linked = ["sections/header-group.json", "templates/index.json", "templates/collection.json"]
    .flatMap((file) => [...readFileSync(`theme/${file}`, "utf8").matchAll(/"handle": "(.+?)"/g)].map((m) => m[1]));
  assert.deepEqual([...new Set(linked)].sort(), CATEGORIES.map((c) => c.handle).sort());
  const listings = await readListings("listings");
  assert.equal(listings.length, readdirSync("listings").length);
  for (const { listing } of listings) {
    assert.ok(CATEGORIES.some((c) => c.tags.some((t) => listing.tags.includes(t))), listing.code);
  }
});
