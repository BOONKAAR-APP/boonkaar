import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import type pg from "pg";
import { migrate } from "../src/migrate.js";
import { recordStock, undoMovement } from "../src/stock.js";
import { freshDatabase } from "./database.js";

let pool: pg.Pool;

before(async () => {
  pool = await freshDatabase();
});
after(() => pool.end());

beforeEach(async () => {
  await pool.query("TRUNCATE products, variants, stock_levels, stock_movements, shopify_pushes RESTART IDENTITY CASCADE");
  await pool.query("INSERT INTO products (code, name) VALUES ('BK-001', 'Sambalpuri Kurti')");
  await pool.query(
    `INSERT INTO variants (product_id, sku, size)
     VALUES (1, 'BK-001-S', 'S'), (1, 'BK-001-M', 'M'), (1, 'BK-001-L', 'L')`,
  );
  await pool.query("INSERT INTO stock_levels (variant_id) SELECT id FROM variants");
  for (const [sku, quantity] of [["BK-001-S", 5], ["BK-001-M", 8], ["BK-001-L", 4]] as const) {
    await recordStock(pool, { source: "stock_in", sku, quantity, reference: "opening" });
  }
});

async function counts() {
  const { rows } = await pool.query<{ size: string; available: number }>(
    "SELECT size, available FROM variants JOIN stock_levels ON variant_id = id ORDER BY id",
  );
  return Object.fromEntries(rows.map((r) => [r.size, r.available]));
}

const sale = (quantity: number, reference: string, sku = "BK-001-M") =>
  recordStock(pool, { source: "shop_sale", sku, quantity, reference });

test("selling 2 medium changes only medium, from 8 to 6", async () => {
  const result = await sale(2, "msg-1");
  assert.equal(result.status, "applied");
  assert.partialDeepStrictEqual(result, { movement: { previous: 8, change: -2, current: 6 } });
  assert.deepEqual(await counts(), { S: 5, M: 6, L: 4 });
});

test("the same message twice is counted once", async () => {
  await sale(2, "msg-1");
  assert.equal((await sale(2, "msg-1")).status, "duplicate");
  assert.equal((await counts()).M, 6);
});

test("ten copies arriving together are counted once", async () => {
  const results = await Promise.all(Array.from({ length: 10 }, () => sale(2, "msg-1")));
  assert.equal(results.filter((r) => r.status === "applied").length, 1);
  assert.equal((await counts()).M, 6);
});

test("the same reference with another quantity is flagged and changes nothing", async () => {
  await sale(2, "msg-1");
  assert.equal((await sale(3, "msg-1")).status, "conflict");
  assert.equal((await counts()).M, 6);
});

test("one message can report two sizes", async () => {
  await sale(1, "msg-1", "BK-001-S");
  await sale(1, "msg-1", "BK-001-L");
  assert.deepEqual(await counts(), { S: 4, M: 8, L: 3 });
});

test("selling more than is left is refused", async () => {
  assert.deepEqual(await sale(9, "msg-1"), {
    status: "insufficient", sku: "BK-001-M", available: 8, requested: 9,
  });
  assert.equal((await counts()).M, 8);
});

test("shop and online buyers racing for the last pieces never go below zero", async () => {
  const results = await Promise.all(
    Array.from({ length: 12 }, (_, i) =>
      recordStock(pool, {
        source: i % 2 ? "shop_sale" : "online_sale",
        sku: "BK-001-M", quantity: 1, reference: `sale-${i}`,
      })),
  );
  assert.equal(results.filter((r) => r.status === "applied").length, 8);
  assert.equal(results.filter((r) => r.status === "insufficient").length, 4);
  assert.equal((await counts()).M, 0);
});

test("an unknown SKU changes nothing", async () => {
  assert.deepEqual(await sale(1, "msg-1", "BK-999-M"), { status: "unknown_sku", sku: "BK-999-M" });
  assert.deepEqual(await counts(), { S: 5, M: 8, L: 4 });
});

test("zero, negative and part quantities are rejected", async () => {
  for (const bad of [0, -1, 1.5, NaN]) await assert.rejects(sale(bad, "msg-1"), RangeError);
});

test("returns, damage and corrections move the count the right way", async () => {
  const base = { sku: "BK-001-M", reference: "r1" };
  await recordStock(pool, { ...base, source: "return_good", quantity: 1 });
  await recordStock(pool, { ...base, source: "online_cancel", quantity: 1 });
  await recordStock(pool, { ...base, source: "damaged", quantity: 3 });
  await recordStock(pool, { ...base, source: "correction", change: -2 });
  assert.equal((await counts()).M, 5);
});

test("undo restores the count once only", async () => {
  const sold = await sale(2, "msg-1");
  assert.ok(sold.status === "applied");
  const undone = await undoMovement(pool, sold.movement.id, "msg-2");
  assert.ok(undone.status === "applied");
  assert.equal((await undoMovement(pool, sold.movement.id, "msg-3")).status, "duplicate");
  assert.equal((await undoMovement(pool, undone.movement.id, "msg-4")).status, "cannot_undo");
  assert.equal((await undoMovement(pool, "99999", "msg-5")).status, "unknown_movement");
  assert.equal((await counts()).M, 8);
});

test("the count always equals the sum of its ledger lines", async () => {
  await sale(3, "msg-1");
  await sale(1, "msg-2", "BK-001-S");
  const { rows } = await pool.query(
    `SELECT variant_id FROM stock_levels JOIN stock_movements USING (variant_id)
     GROUP BY variant_id, available HAVING available <> sum(change)`,
  );
  assert.deepEqual(rows, []);
});

test("ledger lines cannot be edited or deleted", async () => {
  await assert.rejects(pool.query("UPDATE stock_movements SET reference = 'x'"), /cannot be changed/);
  await assert.rejects(pool.query("DELETE FROM stock_movements"), /cannot be changed/);
});

test("database updates are applied only once", async () => {
  assert.deepEqual(await migrate(pool), []);
});
