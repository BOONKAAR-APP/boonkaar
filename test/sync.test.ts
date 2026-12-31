import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import type pg from "pg";
import { buildApp } from "../src/app.js";
import { compareCounts, stockCheck } from "../src/compare.js";
import { recordStock, undoMovement } from "../src/stock.js";
import { Shopify } from "../src/shopify.js";
import { runDueJobs } from "../src/worker.js";
import { freshDatabase } from "./database.js";

const SECRET = "test-secret";
const STORE = "my-store";
let pool: pg.Pool;

/** Stands in for Shopify's website count, and like Shopify ignores a repeated key. */
class FakeStore {
  counts = new Map<string, number>();
  down = false;
  loseNextAnswer = false;
  #keys = new Set<string>();
  readonly shopify = new Shopify(
    { store: STORE, clientId: "id", clientSecret: SECRET },
    (async (url: string, init: RequestInit) => {
      const json = (body: unknown) => new Response(JSON.stringify(body));
      if (url.endsWith("access_token")) return json({ access_token: "t", expires_in: 86_399 });
      const { query, variables } = JSON.parse(init.body as string);
      if (query.startsWith("{ location")) return json({ data: { location: { id: "loc" } } });
      if (query.startsWith("query Counts")) {
        // One item a page, to check that every page is read.
        const items = [...this.counts];
        const at = Number(variables.after ?? 0);
        const nodes = items.slice(at, at + 1).map(([id, quantity]) => ({ item: { id }, quantities: [{ quantity }] }));
        const pageInfo = { hasNextPage: at + 1 < items.length, endCursor: String(at + 1) };
        return json({ data: { location: { inventoryLevels: { nodes, pageInfo } } } });
      }
      if (this.down) return new Response("", { status: 503 });
      assert.match(query, /@idempotent\(key: \$key\)/);
      if (!this.#keys.has(variables.key)) {
        this.#keys.add(variables.key);
        const [{ inventoryItemId, delta }] = variables.input.changes;
        this.counts.set(inventoryItemId, this.counts.get(inventoryItemId)! + delta);
      }
      if (this.loseNextAnswer) {
        this.loseNextAnswer = false;
        throw new Error("connection lost");
      }
      return json({ data: { result: { userErrors: [] } } });
    }) as unknown as typeof fetch,
  );
}
let store: FakeStore;
let app: ReturnType<typeof buildApp>;

before(async () => {
  pool = await freshDatabase();
  app = buildApp(pool, { webhook: { secret: SECRET, store: STORE, onSaved: () => {} } });
});
after(() => pool.end());

beforeEach(async () => {
  await pool.query(
    `TRUNCATE products, variants, stock_levels, stock_movements, incoming_events,
       shopify_pushes, alerts RESTART IDENTITY CASCADE`,
  );
  await pool.query("INSERT INTO products (code, name) VALUES ('BK-001', 'Kurti')");
  await pool.query(
    `INSERT INTO variants (product_id, sku, size)
     VALUES (1, 'BK-001-M', 'M'), (1, 'BK-001-L', 'L'), (1, 'BK-001-XL', 'XL')`,
  );
  await pool.query("INSERT INTO stock_levels (variant_id) SELECT id FROM variants");
  for (const [sku, quantity] of [["BK-001-M", 8], ["BK-001-L", 4], ["BK-001-XL", 2]] as const) {
    await recordStock(pool, { source: "stock_in", sku, quantity, reference: "opening" });
  }
  // M and L are then listed on the website with the same counts. XL is not listed.
  await pool.query(
    "UPDATE variants SET shopify_inventory_item_id = 'item-' || size WHERE size <> 'XL'",
  );
  store = new FakeStore();
  store.counts = new Map([["item-M", 8], ["item-L", 4]]);
});

const send = (topic: string, payload: object, id: string, change: { secret?: string; shop?: string } = {}) => {
  const body = JSON.stringify(payload);
  return app.inject({
    method: "POST",
    url: "/webhooks/shopify",
    headers: {
      "content-type": "application/json",
      "x-shopify-topic": topic,
      "x-shopify-webhook-id": id,
      "x-shopify-shop-domain": change.shop ?? `${STORE}.myshopify.com`,
      "x-shopify-hmac-sha256": createHmac("sha256", change.secret ?? SECRET).update(body).digest("base64"),
    },
    payload: body,
  });
};
const order = (...lines: [id: number, sku: string | null, quantity: number][]) => ({
  id: 1, name: "#1001", line_items: lines.map(([id, sku, quantity]) => ({ id, sku, quantity })),
});
const refund = (restock_type: string, quantity = 1) => ({
  id: 5, order_id: 1,
  refund_line_items: [
    { id: 50, quantity, restock_type, line_item_id: 11, line_item: { id: 11, sku: "BK-001-M", quantity: 2 } },
  ],
});
const work = () => runDueJobs(pool, store.shopify);
const retryNow = () =>
  pool.query("UPDATE incoming_events SET next_attempt_at = now(); UPDATE shopify_pushes SET next_attempt_at = now()");
const alerts = async () =>
  (await pool.query<{ message: string }>("SELECT message FROM alerts ORDER BY id")).rows.map((r) => r.message);
async function ledger() {
  const { rows } = await pool.query<{ size: string; available: number }>(
    "SELECT size, available FROM variants JOIN stock_levels ON variant_id = id ORDER BY id",
  );
  return Object.fromEntries(rows.map((r) => [r.size, r.available]));
}

test("an online order lowers only its own size, and is not sent back to Shopify", async () => {
  assert.equal((await send("orders/create", order([11, "BK-001-M", 2]), "w1")).statusCode, 200);
  await work();
  assert.deepEqual(await ledger(), { M: 6, L: 4, XL: 2 });
  assert.equal(store.counts.get("item-M"), 8);
});

test("the same order alert, repeated or re-sent under a new number, counts once", async () => {
  for (const id of ["w1", "w1", "w2"]) await send("orders/create", order([11, "BK-001-M", 2]), id);
  await work();
  assert.equal((await ledger()).M, 6);
});

test("forged alerts and alerts for another store are refused", async () => {
  const payload = order([11, "BK-001-M", 2]);
  assert.equal((await send("orders/create", payload, "w1", { secret: "wrong" })).statusCode, 401);
  assert.equal((await send("orders/create", payload, "w1", { shop: "x.myshopify.com" })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: "/webhooks/shopify" })).statusCode, 401);
  await work();
  assert.equal((await ledger()).M, 8);
});

test("a shop sale lowers the website count for that size once", async () => {
  await recordStock(pool, { source: "shop_sale", sku: "BK-001-M", quantity: 2, reference: "msg-1" });
  await recordStock(pool, { source: "shop_sale", sku: "BK-001-M", quantity: 2, reference: "msg-1" });
  await work();
  await work();
  assert.deepEqual([...store.counts], [["item-M", 6], ["item-L", 4]]);
});

test("a size that is not on the website is never sent to Shopify", async () => {
  await recordStock(pool, { source: "shop_sale", sku: "BK-001-XL", quantity: 1, reference: "msg-1" });
  assert.equal((await pool.query("SELECT 1 FROM shopify_pushes")).rowCount, 0);
});

test("undoing a shop sale puts the website count back", async () => {
  const sale = await recordStock(pool, { source: "shop_sale", sku: "BK-001-M", quantity: 2, reference: "msg-1" });
  assert.ok(sale.status === "applied");
  await undoMovement(pool, sale.movement.id, "msg-2");
  await work();
  assert.equal(store.counts.get("item-M"), 8);
});

test("an online sale cannot be undone by message", async () => {
  await send("orders/create", order([11, "BK-001-M", 2]), "w1");
  await work();
  const { rows } = await pool.query("SELECT id FROM stock_movements WHERE source = 'online_sale'");
  assert.equal((await undoMovement(pool, rows[0].id, "msg-1")).status, "cannot_undo");
});

test("a shop sale and an online order together leave both counts equal", async () => {
  store.counts.set("item-M", 7); // Shopify has already taken its own sale.
  await send("orders/create", order([11, "BK-001-M", 1]), "w1");
  await recordStock(pool, { source: "shop_sale", sku: "BK-001-M", quantity: 2, reference: "msg-1" });
  await work();
  assert.equal((await ledger()).M, 5);
  assert.equal(store.counts.get("item-M"), 5);
});

test("when Shopify is down the change waits, then is sent once", async () => {
  store.down = true;
  await recordStock(pool, { source: "shop_sale", sku: "BK-001-M", quantity: 2, reference: "msg-1" });
  await work();
  store.down = false;
  await work();
  assert.equal(store.counts.get("item-M"), 8, "waits before trying again");
  await retryNow();
  await work();
  assert.equal(store.counts.get("item-M"), 6);
});

test("a lost answer does not lower the website count twice", async () => {
  store.loseNextAnswer = true;
  await recordStock(pool, { source: "shop_sale", sku: "BK-001-M", quantity: 2, reference: "msg-1" });
  await work();
  await retryNow();
  await work();
  assert.equal(store.counts.get("item-M"), 6);
});

test("the owner is told once when a change keeps failing", async () => {
  store.down = true;
  await recordStock(pool, { source: "shop_sale", sku: "BK-001-M", quantity: 2, reference: "msg-1" });
  for (let i = 0; i < 7; i++) {
    await retryNow();
    await work();
  }
  const messages = await alerts();
  assert.equal(messages.length, 1);
  assert.match(messages[0]!, /BK-001-M/);
});

test("overselling, unknown codes and missing codes change nothing and alert the owner", async () => {
  await send("orders/create", order([11, "BK-001-M", 9], [12, "BK-999", 1], [13, null, 1], [14, "BK-001-L", 1]), "w1");
  await work();
  assert.deepEqual(await ledger(), { M: 8, L: 3, XL: 2 });
  assert.equal((await alerts()).length, 3);
});

test("a cancelled order gives its pieces back once", async () => {
  await send("orders/create", order([11, "BK-001-M", 2]), "w1");
  await send("refunds/create", refund("cancel", 2), "w2");
  await send("refunds/create", refund("cancel", 2), "w3");
  await work();
  assert.equal((await ledger()).M, 8);
});

test("a cancellation that arrives before its order waits for it", async () => {
  await send("refunds/create", refund("cancel", 2), "w1");
  await work();
  assert.equal((await ledger()).M, 8);
  await send("orders/create", order([11, "BK-001-M", 2]), "w2");
  await work();
  await retryNow();
  await work();
  assert.equal((await ledger()).M, 8);
  assert.equal((await pool.query("SELECT 1 FROM stock_movements WHERE source = 'online_cancel'")).rowCount, 1);
});

test("a returned piece is held off sale until its condition is confirmed", async () => {
  await send("orders/create", order([11, "BK-001-M", 1]), "w1");
  store.counts.set("item-M", 8); // Shopify sold one, then put the returned one back.
  await send("refunds/create", refund("return"), "w2");
  await work();
  assert.equal((await ledger()).M, 7);
  assert.equal(store.counts.get("item-M"), 7);
  assert.match((await alerts())[0]!, /good or damaged/);
  await recordStock(pool, { source: "return_good", sku: "BK-001-M", quantity: 1, reference: "msg-1" });
  await work();
  assert.equal((await ledger()).M, 8);
  assert.equal(store.counts.get("item-M"), 8);
});

test("a refund without restocking changes nothing", async () => {
  await send("orders/create", order([11, "BK-001-M", 1]), "w1");
  await send("refunds/create", refund("no_restock"), "w2");
  await work();
  assert.equal((await ledger()).M, 7);
});

test("an order for 1.6 m of fabric takes 1.6 m off the roll, and alerts speak in metres", async () => {
  await pool.query("INSERT INTO products (code, name) VALUES ('BK-010', 'Fabric')");
  await pool.query("INSERT INTO variants (product_id, sku, size) VALUES (2, 'BK-010', '10 cm')");
  await pool.query("INSERT INTO stock_levels (variant_id) SELECT id FROM variants WHERE sku = 'BK-010'");
  await recordStock(pool, { source: "stock_in", sku: "BK-010", quantity: 125, reference: "opening" });
  const buy = (id: number, quantity: number) => ({ name: `#${id}`, line_items: [{ id, sku: "BK-010", quantity, variant_title: "10 cm" }] });
  await send("orders/create", buy(21, 16), "f1");
  await work();
  const left = async () => (await pool.query("SELECT available FROM stock_levels JOIN variants ON id = variant_id WHERE sku = 'BK-010'")).rows[0].available;
  assert.equal(await left(), 109);
  await send("orders/create", buy(22, 110), "f2");
  await work();
  assert.equal(await left(), 109);
  assert.match((await pool.query("SELECT message FROM alerts")).rows[0].message, /needs 11 m of BK-010, but only 10\.9 m/);
});

test("the comparison finds a lasting difference, tells the owner once and corrects nothing", async () => {
  store.counts.set("item-L", 3);
  const nothing = async () => {};
  const expected = [{ sku: "BK-001-L", size: "L", register: 4, website: 3 }];
  assert.deepEqual(await compareCounts(pool, store.shopify, nothing), expected);
  await compareCounts(pool, store.shopify, nothing);
  assert.equal((await alerts()).length, 1);
  assert.equal((await ledger()).L, 4);
  assert.equal(store.counts.get("item-L"), 3);
});

test("the status check says when changes are waiting, when counts match and when they differ", async () => {
  await send("orders/create", order([11, "BK-001-M", 1]), "w1");
  assert.equal(await stockCheck(pool, store.shopify), "changes_waiting");
  await work();
  assert.equal(await stockCheck(pool, store.shopify), "counts_differ", "the website has not taken the piece off");
  store.counts.set("item-M", 7);
  assert.equal(await stockCheck(pool, store.shopify), "counts_match");
});

test("the comparison ignores changes on their way and differences that settle", async () => {
  await recordStock(pool, { source: "shop_sale", sku: "BK-001-M", quantity: 1, reference: "msg-1" });
  store.counts.set("item-L", 3); // An online sale whose alert arrives during the pause.
  const found = await compareCounts(pool, store.shopify, async () => {
    await send("orders/create", order([11, "BK-001-L", 1]), "w1");
    await work();
  });
  assert.deepEqual(found, []);
  assert.deepEqual(await alerts(), []);
});
