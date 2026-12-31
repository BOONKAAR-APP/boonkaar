import { randomUUID } from "node:crypto";
import type pg from "pg";
import { inTransaction } from "./db.js";
import type { Shopify } from "./shopify.js";

export interface Colour {
  code: string;
  name: string;
  colour: string;
}

/** Every product that is shown together with this one, itself included, oldest first. */
export async function coloursOf(pool: pg.Pool, code: string): Promise<Colour[]> {
  const { rows } = await pool.query<Colour>(
    `SELECT p.code, p.name, p.colour FROM products p JOIN products own ON own.code = $1
     WHERE p.code = own.code OR p.design = own.design ORDER BY p.id`, [code]);
  return rows;
}

/** Shows two products, and any already shown with either, as colours of one design. */
export async function joinColours(pool: pg.Pool, code: string, other: string): Promise<void> {
  if (code === other) return;
  await inTransaction(pool, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('product colours'))");
    const { rows } = await client.query<{ code: string; design: string | null }>(
      "SELECT code, design FROM products WHERE code IN ($1, $2)", [code, other]);
    if (rows.length !== 2) throw new Error(`Cannot join ${code} and ${other}: one is missing`);
    await client.query(
      "UPDATE products SET design = $1 WHERE code = ANY($2) OR design = ANY($3)",
      [rows.find((r) => r.code === other)!.design ?? randomUUID(), [code, other], rows.flatMap((r) => r.design ?? [])]);
  });
}

export async function leaveColours(pool: pg.Pool, code: string): Promise<void> {
  await pool.query("UPDATE products SET design = NULL WHERE code = $1", [code]);
}

/** Tells the website about every group whose products or colour names have changed. Safe to repeat. */
export async function sendColours(pool: pg.Pool, shopify: Shopify): Promise<void> {
  const { rows } = await pool.query<Colour & { group: string; sent: string | null; item: string }>(
    `SELECT p.code, p.name, p.colour, coalesce(p.design::text, p.code) AS group, p.colours_sent AS sent,
       (SELECT min(shopify_inventory_item_id) FROM variants v WHERE v.product_id = p.id) AS item
     FROM products p
     WHERE (p.design IS NOT NULL OR p.colours_sent IS NOT NULL)
       AND EXISTS (SELECT 1 FROM variants v WHERE v.product_id = p.id AND v.shopify_inventory_item_id IS NOT NULL)
     ORDER BY p.id`);
  for (const group of Map.groupBy(rows, (r) => r.group).values()) {
    const now = JSON.stringify(group.map(({ code, colour }) => [code, colour]));
    if (group.every((p) => p.sent === now)) continue;
    // A product that has left its group is told that it is on its own.
    await shopify.saveColours(group.map(({ item, colour, name }) => ({ item, colour: colour || name })));
    await pool.query("UPDATE products SET colours_sent = $1 WHERE code = ANY($2)", [now, group.map((p) => p.code)]);
  }
}
