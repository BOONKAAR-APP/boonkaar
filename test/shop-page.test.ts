import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import type pg from "pg";
import { buildApp } from "../src/app.js";
import { checkProducts } from "../src/check-products.js";
import { shopPassword } from "../src/shop-page.js";
import { recordStock } from "../src/stock.js";
import { freshDatabase } from "./database.js";
import { fakeShopify } from "./fake-shopify.js";

const PASSWORD = "three red lotus";
let pool: pg.Pool;
let app: ReturnType<typeof buildApp>;
let cookie: string;
let woken: number;
let store: ReturnType<typeof fakeShopify>;
const start = () => buildApp(pool, { shopPage: { password: PASSWORD, shopify: store.shopify, onChanged: () => void woken++ } });

before(async () => { pool = await freshDatabase(); });
after(() => pool.end());
beforeEach(async () => {
  await pool.query("TRUNCATE products, variants, stock_levels, stock_movements, shopify_pushes, alerts RESTART IDENTITY CASCADE");
  await pool.query("INSERT INTO products (code, name) VALUES ('BK-002', 'Blue <Kurti> Set')");
  await pool.query(`INSERT INTO variants (product_id, sku, size, shopify_inventory_item_id)
    VALUES (1, 'BK-002-40', '40', 'a'), (1, 'BK-002-42', '42', 'b')`);
  await pool.query("INSERT INTO stock_levels (variant_id) SELECT id FROM variants");
  for (const sku of ["BK-002-40", "BK-002-42"]) await recordStock(pool, { source: "stock_in", sku, quantity: 2, reference: "opening" });
  await pool.query("TRUNCATE shopify_pushes");
  woken = 0;
  store = fakeShopify();
  for (const item of ["a", "b", "c"]) store.state.prices.set(item, "1500.00");
  app = start();
  cookie = String((await post("/shop/login", { password: PASSWORD }, "")).headers["set-cookie"]).split(";")[0]!;
});

const post = (url: string, fields: Record<string, string> = {}, as = cookie, headers = {}) => app.inject({
  method: "POST", url, payload: new URLSearchParams(fields).toString(),
  headers: { "content-type": "application/x-www-form-urlencoded", cookie: as, ...headers },
});
const get = (url: string, as = cookie) => app.inject({ url, headers: { cookie: as } });
const fieldsOf = (body: string) => Object.fromEntries([...body.matchAll(/name="(\w+)" value="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]));
const count = async (sku = "BK-002-42") =>
  (await pool.query("SELECT available FROM stock_levels JOIN variants ON id = variant_id WHERE sku = $1", [sku])).rows[0].available;
const pushes = async () => (await pool.query("SELECT change FROM shopify_pushes ORDER BY id")).rows.map((r) => r.change);

test("nobody sees or changes anything without the password", async () => {
  for (const url of ["/shop", "/shop/change?kind=shop_sale&sku=BK-002-42", "/shop/photo/BK-002", "/shop/undo/1"]) {
    const { body } = await get(url, "");
    assert.match(body, /type="password"/);
    assert.doesNotMatch(body, /Blue/);
  }
  const forged = `boonkaar_shop=${Date.now() + 1e9}.${"0".repeat(64)}`;
  for (const as of ["", forged, cookie.replace(/=(\d+)/, (_m, n) => `=${Number(n) + 1}`)]) {
    await post("/shop/change", { sku: "BK-002-42", kind: "shop_sale", pieces: "1", once: crypto.randomUUID() }, as);
  }
  assert.equal(await count(), 2);
});

test("a sale is saved only after Yes, once, for one size, and goes to the website", async () => {
  const question = await get("/shop/change?kind=shop_sale&sku=BK-002-42");
  assert.match(question.body, /2 → 1/);
  assert.equal(await count(), 2);
  const fields = fieldsOf(question.body);
  const [first, second] = await Promise.all([post("/shop/change", fields), post("/shop/change", fields)]);
  assert.equal(first.headers.location, second.headers.location);
  assert.deepEqual([await count(), await count("BK-002-40"), await pushes()], [1, 2, [-1]]);
  assert.ok(woken > 0);
  const home = (await get(first.headers.location!)).body;
  assert.match(home, /Saved\.<\/b> Blue &lt;Kurti&gt; Set, size 42: 2 → 1/);
});

test("the count cannot go below zero", async () => {
  assert.equal(fieldsOf((await get("/shop/change?kind=shop_sale&sku=BK-002-42&pieces=9")).body).pieces, "2");
  const fields = fieldsOf((await get("/shop/change?kind=shop_sale&sku=BK-002-42&pieces=2")).body);
  await recordStock(pool, { source: "online_sale", sku: "BK-002-42", quantity: 1, reference: "line:1" });
  const answer = await post("/shop/change", fields);
  assert.match(answer.body, /I changed nothing.*only 1 piece/);
  assert.equal(await count(), 1);
});

test("new pieces are added, and a change can be taken back once", async () => {
  await post("/shop/change", fieldsOf((await get("/shop/change?kind=stock_in&sku=BK-002-42&pieces=3")).body));
  assert.equal(await count(), 5);
  const link = (await get("/shop")).body.match(/\/shop\/undo\/\d+/)![0];
  assert.match((await get(link)).body, /New stock: 3 pieces/);
  await post(link);
  await post(link);
  assert.deepEqual([await count(), await pushes()], [2, [3, -3]]);
  assert.match((await get("/shop")).body, /Taken back/);
});

test("online orders and the first count cannot be taken back here", async () => {
  await recordStock(pool, { source: "online_sale", sku: "BK-002-42", quantity: 1, reference: "line:1" });
  for (const { id } of (await pool.query("SELECT id FROM stock_movements")).rows) await post(`/shop/undo/${id}`);
  assert.deepEqual([await count(), await count("BK-002-40")], [1, 2]);
});

test("bad amounts and forms from other websites change nothing", async () => {
  const fields = fieldsOf((await get("/shop/change?kind=shop_sale&sku=BK-002-42")).body);
  const wrongs: Record<string, string>[] = [{ pieces: "-1" }, { pieces: "1.5" }, { pieces: "x" }, { kind: "online_sale" }, { sku: "BK-009" }, { once: "" }];
  for (const change of wrongs) {
    await post("/shop/change", { ...fields, ...change });
  }
  assert.equal((await post("/shop/change", fields, cookie, { origin: "https://other.example" })).statusCode, 403);
  assert.equal((await post("/shop/change", fields, cookie, { "sec-fetch-site": "cross-site" })).statusCode, 403);
  assert.equal(await count(), 2);
});

test("guessing is stopped after ten wrong passwords, without logging the owner out", async () => {
  for (let i = 0; i < 10; i++) assert.equal((await post("/shop/login", { password: "wrong" }, "")).statusCode, 401);
  assert.equal((await post("/shop/login", { password: PASSWORD }, "")).statusCode, 429);
  assert.match((await get("/shop")).body, /What did you sell/);
});

test("problems are shown until they are checked", async () => {
  await pool.query("INSERT INTO alerts (reference, message) VALUES ('a', 'Count the shelf.')");
  assert.match((await get("/shop")).body, /Count the shelf/);
  await post("/shop/checked/1");
  assert.doesNotMatch((await get("/shop")).body, /Count the shelf/);
});

test("a short password keeps the page off", () => {
  assert.equal(shopPassword({ SHOP_PAGE_PASSWORD: "short" }), undefined);
  assert.equal(shopPassword({ SHOP_PAGE_PASSWORD: ` ${PASSWORD} ` }), PASSWORD);
});

test("fabric is sold and added in metres, in steps of 10 cm", async () => {
  await pool.query("INSERT INTO products (code, name) VALUES ('BK-010', 'Maroon Fabric')");
  await pool.query("INSERT INTO variants (product_id, sku, size, shopify_inventory_item_id) VALUES (2, 'BK-010', '10 cm', 'c')");
  await pool.query("INSERT INTO stock_levels (variant_id) SELECT id FROM variants WHERE sku = 'BK-010'");
  await recordStock(pool, { source: "stock_in", sku: "BK-010", quantity: 125, reference: "opening" });
  await pool.query("TRUNCATE shopify_pushes");
  const ask = "/shop/change?kind=shop_sale&sku=BK-010";
  assert.match((await get("/shop")).body, /<b>12\.5 m<\/b>/);
  assert.match((await get(ask)).body, /How many metres did you sell/);
  assert.match((await get(`${ask}&metres=13`)).body, /Only 12\.5 m is left/);
  assert.match((await get(`${ask}&metres=lots`)).body, /as a number/);
  // Cloth cut between two steps is counted as the longer one, so the website never offers too much.
  assert.match((await get(`${ask}&metres=1.25`)).body, /12\.5 m → 11\.2 m/);
  const question = (await get(`${ask}&metres=1,6`)).body;
  assert.match(question, /Yes, 1\.6 m sold/);
  assert.match(question, /metres=1\.7/);
  const done = await post("/shop/change", fieldsOf(question));
  assert.deepEqual([await count("BK-010"), await pushes()], [109, [-16]]);
  const home = (await get(done.headers.location!)).body;
  assert.match(home, /Maroon Fabric: 12\.5 m → 10\.9 m/);
  assert.match(home, /Shop sale: 1\.6 m of Maroon Fabric</);
  await post("/shop/change", fieldsOf((await get("/shop/change?kind=stock_in&sku=BK-010&metres=2.18")).body));
  assert.equal(await count("BK-010"), 130);
});

const hidden = (body: string) => Object.fromEntries([...body.matchAll(/type="hidden" name="([^"]+)" value="([^"]*)"/g)].map((m) => [m[1]!, m[2]!]));
const ask = (code: string, fields: Record<string, string>) => get(`/shop/edit/${code}?${new URLSearchParams({ check: "1", ...fields })}`);

test("the owner changes the price and the stock of a product after one Yes", async () => {
  assert.match((await get("/shop")).body, /href="\/shop\/edit\/BK-002"/);
  const form = (await get("/shop/edit/BK-002")).body;
  assert.match(form, /name="price" value="1500"/);
  assert.match(form, /name="stock BK-002-42" value="2"/);
  const question = await ask("BK-002", { price: "1400", "stock BK-002-40": "5", "stock BK-002-42": "0" });
  assert.match(question.body, /₹1,500 → <b>₹1,400/);
  assert.match(question.body, /2 → <b>5 pieces/);
  assert.doesNotMatch(question.body, /big price change/);
  assert.deepEqual([await count(), store.state.prices.get("a")], [2, "1500.00"]);
  const fields = hidden(question.body);
  await Promise.all([post("/shop/edit/BK-002", fields), post("/shop/edit/BK-002", fields)]);
  assert.deepEqual([await count("BK-002-40"), await count(), (await pushes()).toSorted()], [5, 0, [-2, 3]]);
  assert.deepEqual([store.state.prices.get("a"), store.state.prices.get("b"), store.state.prices.get("c")], ["1400.00", "1400.00", "1500.00"]);
  assert.ok(woken > 0);
  assert.match((await get("/shop/edit/BK-002?saved=1")).body, /Saved\.[^]*name="price" value="1400"/);
  const home = (await get("/shop")).body;
  assert.match(home, /Stock changed: 2 pieces → 5 pieces/);
  await post(home.match(/\/shop\/undo\/\d+/)![0]);
  assert.equal(await count(), 2);
});

test("a sale while the owner is looking is not overwritten", async () => {
  const fields = hidden((await ask("BK-002", { price: "1500", "stock BK-002-40": "3", "stock BK-002-42": "9" })).body);
  assert.equal(fields.price, undefined);
  await recordStock(pool, { source: "online_sale", sku: "BK-002-42", quantity: 1, reference: "line:1" });
  assert.match((await post("/shop/edit/BK-002", fields)).body, /did not change size 42/);
  assert.deepEqual([await count("BK-002-40"), await count()], [3, 1]);
});

test("wrong answers, a silent Shopify and strangers change nothing", async () => {
  const same = { price: "1500", "stock BK-002-40": "2", "stock BK-002-42": "2" };
  assert.match((await ask("BK-002", same)).body, /Nothing is different/);
  for (const price of ["", "0", "-5", "12.5", "x", "9999999"]) assert.match((await ask("BK-002", { ...same, price })).body, /whole rupees/);
  for (const stock of ["", "-1", "1.5", "1000", "x"]) assert.match((await ask("BK-002", { ...same, "stock BK-002-42": stock })).body, /pieces of size 42/);
  assert.match((await ask("BK-002", { ...same, price: "150" })).body, /big price change/);
  const fields = hidden((await ask("BK-002", { ...same, price: "1400", "stock BK-002-42": "7" })).body);
  assert.match((await post("/shop/edit/BK-002", fields, "")).body, /type="password"/);
  store.state.pricesDown = true;
  assert.equal((await post("/shop/edit/BK-002", fields)).statusCode, 502);
  assert.match((await get("/shop/edit/BK-002")).body, /can’t read the price/);
  assert.deepEqual([await count(), store.state.prices.get("a")], [2, "1500.00"]);
  // Stock can still be changed while the price cannot be read.
  await post("/shop/edit/BK-002", hidden((await ask("BK-002", { "stock BK-002-40": "2", "stock BK-002-42": "4" })).body));
  assert.equal(await count(), 4);
  assert.equal((await get("/shop/edit/BK-999")).headers.location, "/shop");
});

test("fabric is changed by its price for 1 metre and its metres", async () => {
  await pool.query("INSERT INTO products (code, name) VALUES ('BK-010', 'Maroon Fabric')");
  await pool.query("INSERT INTO variants (product_id, sku, size, shopify_inventory_item_id) VALUES (2, 'BK-010', '10 cm', 'c')");
  await pool.query("INSERT INTO stock_levels (variant_id) SELECT id FROM variants WHERE sku = 'BK-010'");
  await recordStock(pool, { source: "stock_in", sku: "BK-010", quantity: 125, reference: "opening" });
  store.state.prices.set("c", "25.00");
  const form = (await get("/shop/edit/BK-010")).body;
  assert.match(form, /value="12\.5"/);
  assert.match(form, /name="metre_price" value="250"/);
  // Changing only the metres leaves the price alone.
  assert.equal(hidden((await ask("BK-010", { metre_price: "250", "stock BK-010": "12" })).body).metre_price, undefined);
  // A page opened before the change still says 30 for 10 cm, which must not become 30 a metre.
  await post("/shop/edit/BK-010", { once: crypto.randomUUID(), price: "30" });
  assert.equal(store.state.prices.get("c"), "25.00");
  assert.match((await ask("BK-010", { metre_price: "250", "stock BK-010": "lots" })).body, /as a number/);
  const question = (await ask("BK-010", { metre_price: "299", "stock BK-010": "11.28 m" })).body;
  assert.match(question, /₹250 → <b>₹299<\/b><small>1\.6 m will cost ₹478\.40/);
  assert.match(question, /12\.5 m → <b>11\.2 m/);
  await post("/shop/edit/BK-010", hidden(question));
  assert.deepEqual([await count("BK-010"), store.state.prices.get("c"), store.state.prices.get("a")], [112, "29.90", "1500.00"]);
  await post("/shop/edit/BK-010", hidden((await ask("BK-010", { metre_price: "299", "stock BK-010": "0" })).body));
  assert.equal(await count("BK-010"), 0);
});

test("prices are shown, and those that look like typing mistakes are pointed out", async () => {
  await pool.query("INSERT INTO products (code, name, design) SELECT c, c, '00000000-0000-4000-8000-000000000000' FROM unnest(ARRAY['BK-010', 'BK-011']) c");
  await pool.query("INSERT INTO variants (product_id, sku, size, shopify_inventory_item_id) VALUES (2, 'BK-010', '10 cm', 'c'), (3, 'BK-011', '10 cm', 'd')");
  await pool.query("INSERT INTO stock_levels (variant_id, available) SELECT id, 125 FROM variants WHERE sku LIKE 'BK-01%'");
  const warnings = async () => (await checkProducts(pool, store.shopify)).map((p) => p.warnings);
  for (const item of ["c", "d"]) store.state.prices.set(item, "25.00");
  assert.deepEqual(await warnings(), [[], [], []]);
  const home = (await get("/shop")).body;
  assert.match(home, /<p>₹1,500<\/p>/);
  assert.match(home, /<p>₹250 a metre<\/p>/);

  store.state.prices.set("d", "250.00");
  store.state.prices.set("c", "2.50");
  store.state.prices.set("b", "1400.00");
  await pool.query("UPDATE stock_levels SET available = 990 WHERE variant_id = (SELECT id FROM variants WHERE sku = 'BK-010')");
  assert.deepEqual(await warnings(), [["sizes_cost_different"], ["price_very_low", "long_roll", "colours_cost_different"], ["price_very_high", "colours_cost_different"]]);
  assert.match((await get("/shop")).body, /price of 1 metre looks very high/);
  store.state.prices.delete("a");
  assert.deepEqual((await warnings())[0], ["price_missing"]);
  store.state.pricesDown = true;
  const without = await get("/shop");
  assert.equal(without.statusCode, 200);
  assert.doesNotMatch(without.body, /₹/);
});
