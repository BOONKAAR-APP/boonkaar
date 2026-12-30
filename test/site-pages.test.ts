import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { readFileSync } from "node:fs";
import type pg from "pg";
import { Shopify } from "../src/shopify.js";
import { readSitePage, SITE_PAGES, syncSitePage } from "../src/site-pages.js";
import { freshDatabase } from "./database.js";

let pool: pg.Pool;
before(async () => { pool = await freshDatabase(); });
after(() => pool.end());
beforeEach(() => pool.query("TRUNCATE site_pages"));

const about = SITE_PAGES.find((p) => p.name === "about")!;
const returns = SITE_PAGES.find((p) => p.name === "returns")!;

function fakeStore(options: { refuse?: string; drop?: boolean } = {}) {
  const pages = new Map<string, { id: string; handle: string; title: string; body: string }>();
  const policies = new Map([["REFUND_POLICY", "old words"]]);
  const changes: string[] = [];
  const shopify = new Shopify({ store: "s", clientId: "id", clientSecret: "x" }, (async (url: string, init: RequestInit) => {
    if (url.endsWith("access_token")) return new Response(JSON.stringify({ access_token: "t", expires_in: 86_399 }));
    const { query, variables: v } = JSON.parse(init.body as string);
    const json = (data: unknown) => new Response(JSON.stringify({ data }));
    if (query.startsWith("query Page(")) {
      // Shopify's search can also return pages whose handle is only similar.
      return json({ pages: { nodes: [{ id: "x", handle: "about-us-2", body: "other" }, ...pages.values()] } });
    }
    if (query.startsWith("query Policies")) {
      return json({ shop: { shopPolicies: [...policies].map(([type, body]) => ({ type, body })) } });
    }
    changes.push(query.match(/^mutation (\w+)/)![1]!);
    if (options.refuse) return json({ result: { userErrors: [{ message: options.refuse }] } });
    if (options.drop) return json({ result: { userErrors: [] } });
    if (v.shopPolicy) policies.set(v.shopPolicy.type, v.shopPolicy.body);
    else if (v.id) Object.assign([...pages.values()].find((p) => p.id === v.id)!, v.page);
    else {
      assert.equal(v.page.isPublished, true);
      pages.set(v.page.handle, { id: "1", ...v.page });
    }
    return json({ result: { userErrors: [] } });
  }) as unknown as typeof fetch);
  return { shopify, pages, policies, changes };
}

test("an approved page is added once and changed only when its words change", async () => {
  const store = fakeStore();
  assert.equal(await syncSitePage(pool, store.shopify, about, "<p>One</p>"), "written");
  assert.equal(await syncSitePage(pool, store.shopify, about, "<p>One</p>"), "unchanged");
  assert.equal(await syncSitePage(pool, store.shopify, about, "<p>Two</p>"), "written");
  assert.deepEqual(store.changes, ["AddPage", "ChangePage"]);
  assert.equal(store.pages.get("about-us")!.body, "<p>Two</p>");
});

test("the contact page uses the theme's contact form", async () => {
  const store = fakeStore();
  await syncSitePage(pool, store.shopify, SITE_PAGES.find((p) => p.name === "contact")!, "<p>Call us</p>");
  assert.equal((store.pages.get("contact") as any).templateSuffix, "contact");
  readFileSync("theme/templates/page.contact.json");
});

test("a change the owner makes in Shopify stays", async () => {
  const store = fakeStore();
  await syncSitePage(pool, store.shopify, about, "<p>One</p>");
  store.pages.get("about-us")!.body = "<p>Mine</p>";
  await syncSitePage(pool, store.shopify, about, "<p>One</p>");
  assert.equal(store.pages.get("about-us")!.body, "<p>Mine</p>");
});

test("a policy is written and the words it replaced are kept", async () => {
  const store = fakeStore();
  await syncSitePage(pool, store.shopify, returns, "<p>New</p>");
  assert.equal(store.policies.get("REFUND_POLICY"), "<p>New</p>");
  assert.equal((await pool.query("SELECT replaced_body FROM site_pages")).rows[0].replaced_body, "old words");
});

test("a page Shopify refuses or loses is tried again next time", async () => {
  await assert.rejects(syncSitePage(pool, fakeStore({ refuse: "No" }).shopify, about, "<p>One</p>"), /No/);
  await assert.rejects(syncSitePage(pool, fakeStore({ drop: true }).shopify, returns, "<p>One</p>"), /did not keep/);
  assert.equal((await pool.query("SELECT 1 FROM site_pages")).rowCount, 0);
});

test("a page without approved words is left out", async () => {
  const folder = await mkdtemp(join(tmpdir(), "pages-"));
  await writeFile(join(folder, "about.html"), "<p>Hello</p>\n");
  assert.equal(await readSitePage(folder, about), "<p>Hello</p>");
  assert.equal(await readSitePage(folder, returns), undefined);
});

test("the theme's footer links to every page", () => {
  const linked = readFileSync("theme/sections/footer.liquid", "utf8").match(/handles = '(.+?)'/)![1]!.split(",");
  for (const page of SITE_PAGES) if ("handle" in page) assert.ok(linked.includes(page.handle));
});
