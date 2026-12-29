import type pg from "pg";
import { raiseAlert } from "./orders.js";
import type { Shopify } from "./shopify.js";

export interface Difference {
  sku: string;
  register: number;
  website: number;
}

/** Listed sizes whose two counts differ, leaving out any with a change still on its way. */
async function findDifferences(pool: pg.Pool, shopify: Shopify): Promise<Difference[]> {
  const website = await shopify.stockCounts();
  // Read after Shopify answers, so a change made meanwhile shows up as still on its way.
  const { rows } = await pool.query<{ sku: string; item: string; register: number }>(
    `SELECT v.sku, v.shopify_inventory_item_id AS item, s.available AS register
     FROM variants v JOIN stock_levels s ON s.variant_id = v.id
     WHERE v.shopify_inventory_item_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM shopify_pushes p WHERE p.variant_id = v.id AND p.done_at IS NULL)
       AND NOT EXISTS (SELECT 1 FROM incoming_events WHERE done_at IS NULL)
     ORDER BY v.sku`,
  );
  return rows.flatMap(({ sku, item, register }) => {
    const count = website.get(item) ?? 0;
    return count === register ? [] : [{ sku, register, website: count }];
  });
}

/** A quick look for the public status page, so it gives no codes, counts or order numbers. */
export async function stockCheck(pool: pg.Pool, shopify: Shopify): Promise<string> {
  const { rows } = await pool.query<{ waiting: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM incoming_events WHERE done_at IS NULL)
         OR EXISTS (SELECT 1 FROM shopify_pushes WHERE done_at IS NULL) AS waiting`,
  );
  if (rows[0]!.waiting) return "changes_waiting";
  return (await findDifferences(pool, shopify)).length ? "counts_differ" : "counts_match";
}

/** For the test order only: the last online changes and what the register then holds. */
export async function testOrderReport(pool: pg.Pool): Promise<string[]> {
  const { rows } = await pool.query<{ line: string }>(
    `SELECT m.source || ' ' || v.sku || ' ' || m.change || ', left ' || s.available AS line
     FROM stock_movements m JOIN variants v ON v.id = m.variant_id JOIN stock_levels s ON s.variant_id = v.id
     WHERE m.source IN ('online_sale', 'online_cancel') ORDER BY m.id DESC LIMIT 5`,
  );
  return rows.map((r) => r.line);
}

/**
 * Tells the owner about sizes whose counts differ, at most once a day for each.
 * It never corrects a count itself: the owner decides after looking at the shelf.
 * It looks twice, `pause` apart, because an order may be only seconds old.
 */
export async function compareCounts(
  pool: pg.Pool,
  shopify: Shopify,
  pause: () => Promise<unknown>,
): Promise<Difference[]> {
  const first = await findDifferences(pool, shopify);
  if (!first.length) return [];
  await pause();
  const second = await findDifferences(pool, shopify);
  const lasting = second.filter((now) =>
    first.some((d) => d.sku === now.sku && d.website - d.register === now.website - now.register),
  );
  const day = new Date().toISOString().slice(0, 10);
  for (const { sku, register, website } of lasting) {
    await raiseAlert(pool, `mismatch:${sku}:${day}`,
      `${sku} shows ${website} on the website but ${register} in the stock register. ` +
      `Please count the pieces on the online shelf.`);
  }
  return lasting;
}
