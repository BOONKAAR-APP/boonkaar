import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import type pg from "pg";
import { addAsDraft, type Listing, readListings, syncListing, syncWords } from "../src/listings.js";
import { coloursOf, leaveColours } from "../src/colours.js";
import { recordStock } from "../src/stock.js";
import { fakeShopify } from "./fake-shopify.js";
import { freshDatabase } from "./database.js";

const listing: Listing = {
  code: "BK-001", title: "Kurti Set", handle: "kurti-set-bk-001", descriptionHtml: "<p>Cotton</p>",
  productType: "Kurti Set", tags: ["Cotton"], price: 1499,
  sizes: [{ size: "40", pieces: 3 }, { size: "46", pieces: 1 }],
  photos: [{ file: "1.jpg", alt: "Front" }, { file: "2.jpg", alt: "Close" }],
};
let pool: pg.Pool;
let root: string;

const noWait = async () => {};
const entry = async () => (await readListings(root))[0]!;
const write = (l: object, name = "BK-001") => writeFile(join(root, name, "listing.json"), JSON.stringify(l));

before(async () => { pool = await freshDatabase(); });
after(async () => { await pool.end(); await rm(root, { recursive: true }); });
beforeEach(async () => {
  await pool.query("TRUNCATE products, variants, stock_levels, stock_movements, shopify_pushes RESTART IDENTITY CASCADE");
  root = await mkdtemp(join(tmpdir(), "listings-"));
  await mkdir(join(root, "BK-001"));
  await write(listing);
  for (const n of ["1", "2"]) await writeFile(join(root, "BK-001", `${n}.jpg`), `photo ${n}`);
});

test("an approved listing becomes a hidden draft with the right sizes, price and photos", async () => {
  const { state, shopify } = fakeShopify();
  assert.deepEqual(await addAsDraft(pool, shopify, await entry(), noWait), []);
  const saved = state.products.get("kurti-set-bk-001");
  assert.equal(saved.status, "DRAFT");
  assert.deepEqual(saved.variants.map((v: any) => [v.sku, v.price, v.inventoryPolicy, v.inventoryQuantities[0].quantity]),
    [["BK-001-40", "1499", "DENY", 3], ["BK-001-46", "1499", "DENY", 1]]);
  assert.deepEqual(state.uploads.sort(), ["photo 1", "photo 2"]);
  assert.deepEqual(saved.files.map((f: any) => f.alt), ["Front", "Close"]);
  const { rows } = await pool.query("SELECT shopify_inventory_item_id AS item FROM variants ORDER BY id");
  assert.deepEqual(rows.map((r) => r.item), ["item-BK-001-40", "item-BK-001-46"]);
  assert.equal((await pool.query("SELECT 1 FROM shopify_pushes")).rowCount, 0, "opening stock is not sent twice");
});

test("a restart neither saves the draft again nor counts the stock again", async () => {
  const { state, shopify } = fakeShopify();
  await addAsDraft(pool, shopify, await entry(), noWait);
  await addAsDraft(pool, shopify, await entry(), noWait);
  assert.equal(state.saves, 1);
  assert.equal((await pool.query("SELECT 1 FROM stock_movements")).rowCount, 2);
});

test("a lost answer is retried on the same product, with the register's current count", async () => {
  const { state, shopify } = fakeShopify();
  state.loseNextSave = true;
  await assert.rejects(addAsDraft(pool, shopify, await entry(), noWait), /connection lost/);
  await recordStock(pool, { source: "shop_sale", sku: "BK-001-40", quantity: 1, reference: "msg-1" });
  assert.deepEqual(await addAsDraft(pool, shopify, await entry(), noWait), []);
  assert.equal(state.products.size, 1);
  assert.equal(state.products.get("kurti-set-bk-001").variants[0].inventoryQuantities[0].quantity, 2);
});

test("a wrong draft is reported, not changed", async () => {
  const { state, shopify } = fakeShopify();
  await addAsDraft(pool, shopify, await entry(), noWait);
  Object.assign(state.products.get("kurti-set-bk-001"), { status: "ACTIVE" });
  assert.deepEqual(await addAsDraft(pool, shopify, await entry(), noWait), ["status is ACTIVE"]);
  assert.equal(state.saves, 1);
});

test("a product is shown on the locked website only once the owner has approved it", async () => {
  const { state, shopify } = fakeShopify();
  const product = () => state.products.get("kurti-set-bk-001");
  const sync = async (locked = true) => (await syncListing(pool, shopify, await entry(), locked, noWait)).state;
  assert.equal(await sync(), "hidden_draft_checked");
  await write({ ...listing, showOnWebsite: true });
  assert.equal(await sync(false), "hidden_draft_checked", "customers could already open the website");
  assert.equal(product().status, "DRAFT");
  assert.equal(await sync(), "on_website");
  assert.equal(product().status, "ACTIVE");
  assert.deepEqual(state.channels, ["Online Store"]);
  assert.equal(await sync(false), "on_website", "a restart after opening the store changes nothing");
});

test("a product the owner hides again stays hidden after a restart", async () => {
  const { state, shopify } = fakeShopify();
  await write({ ...listing, showOnWebsite: true });
  const sync = async () => (await syncListing(pool, shopify, await entry(), true, noWait)).state;
  await sync();
  state.products.get("kurti-set-bk-001").status = "DRAFT";
  assert.equal(await sync(), "hidden_by_owner");
  assert.equal(state.products.get("kurti-set-bk-001").status, "DRAFT");
});

test("a product that would also show outside the website stays a draft", async () => {
  const { state, shopify } = fakeShopify();
  state.channels.push("Shop");
  await write({ ...listing, showOnWebsite: true });
  const { state: result, problems } = await syncListing(pool, shopify, await entry(), true, noWait);
  assert.deepEqual([result, problems], ["needs_checking", ["it would also show on Shop"]]);
  assert.equal(state.products.get("kurti-set-bk-001").status, "DRAFT");
});

test("new approved words are written once and change nothing else", async () => {
  const { state, shopify } = fakeShopify();
  await write({ ...listing, showOnWebsite: true });
  await syncListing(pool, shopify, await entry(), true, noWait);
  assert.equal(await syncWords(pool, shopify, listing), false);
  const before = structuredClone(state.products.get(listing.handle));
  const changed = { ...listing, title: "Cotton Kurti Set", descriptionHtml: "<p>In cotton</p>", revision: 2 };
  assert.equal(await syncWords(pool, shopify, changed), true);
  const saved = state.products.get(listing.handle);
  assert.deepEqual(saved, { ...before, title: changed.title, descriptionHtml: changed.descriptionHtml });
  assert.equal((await pool.query("SELECT name FROM products")).rows[0].name, "Cotton Kurti Set");
  saved.title = "Mine";
  assert.equal(await syncWords(pool, shopify, changed), false);
  assert.equal(saved.title, "Mine");
});

test("mistakes in a listing file are refused", async () => {
  for (const change of [{ code: "BK-002" }, { handle: "kurti-set" }, { price: 0 }, { sizes: [] }, { photos: [] },
    { sizes: [{ size: "40", pieces: 0 }] }]) {
    await write({ ...listing, ...change });
    await assert.rejects(readListings(root), /^Error: Listing BK-001/);
  }
  assert.deepEqual(await readListings(join(root, "none")), []);
});

test("a listing that is another colour joins its design once, and can be taken out later", async () => {
  const { shopify } = fakeShopify();
  await write({ ...listing, showOnWebsite: true, colour: "Red" });
  await mkdir(join(root, "BK-002"));
  await write({ ...listing, code: "BK-002", handle: "kurti-set-bk-002", showOnWebsite: true, colour: "Blue", sameAs: "BK-001" }, "BK-002");
  for (const n of ["1", "2"]) await writeFile(join(root, "BK-002", `${n}.jpg`), `blue photo ${n}`);
  const syncAll = async () => {
    for (const e of await readListings(root)) {
      assert.equal((await syncListing(pool, shopify, e, true, noWait)).state, "on_website");
    }
  };
  await syncAll();
  assert.deepEqual((await coloursOf(pool, "BK-001")).map((c) => [c.code, c.colour]), [["BK-001", "Red"], ["BK-002", "Blue"]]);
  await leaveColours(pool, "BK-002");
  await syncAll();
  assert.equal((await coloursOf(pool, "BK-001")).length, 1);
});
