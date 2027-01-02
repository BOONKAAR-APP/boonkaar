import type pg from "pg";
import { isByLength, metreFromPiece } from "./length.js";
import type { Shopify } from "./shopify.js";

/** Things that are often typing mistakes. The owner decides; nothing is changed because of them. */
const WARNINGS = {
  price_missing: "I can’t find the price in Shopify.",
  sizes_cost_different: "The sizes have different prices.",
  price_very_high: "This price of 1 metre looks very high.",
  price_very_low: "This price looks very low.",
  colours_cost_different: "The other colours of this design have a different price.",
  long_roll: "This is a very long roll. Please check the metres.",
} as const;
export type Warning = keyof typeof WARNINGS;
export const warningText = (warning: Warning): string => WARNINGS[warning];

/** ₹1,500 a metre is well above ordinary Sambalpuri cotton. */
const HIGH_FOR_A_METRE = 1_500;
/** Below this it is probably the price of 10 cm. */
const LOW_FOR_A_METRE = 100;
const LOW_FOR_A_PIECE = 200;
/** The owner's rolls are about 12.5 m. */
const LONG_ROLL = 200;

export interface ProductCheck {
  code: string;
  /** In rupees, for 1 metre of fabric or for one piece. Missing when Shopify has none, or more than one. */
  price?: number;
  fabric: boolean;
  warnings: Warning[];
}

/** Reads every product's price from Shopify and points out what looks unusual. Changes nothing. */
export async function checkProducts(pool: pg.Pool, shopify: Shopify): Promise<ProductCheck[]> {
  const { rows } = await pool.query<{ code: string; design: string | null; size: string; available: number; item: string }>(
    `SELECT p.code, p.design, v.size, s.available, v.shopify_inventory_item_id AS item
     FROM products p JOIN variants v ON v.product_id = p.id JOIN stock_levels s ON s.variant_id = v.id
     WHERE v.shopify_inventory_item_id IS NOT NULL ORDER BY p.id, v.id`);
  const saved: Awaited<ReturnType<Shopify["readPrices"]>> = new Map();
  for (let at = 0; at < rows.length; at += 100) {
    for (const [item, price] of await shopify.readPrices(rows.slice(at, at + 100).map((r) => r.item))) saved.set(item, price);
  }
  const products = [...Map.groupBy(rows, (r) => r.code)].map(([code, sizes]) => {
    const fabric = sizes.some((s) => isByLength(s.size));
    const found = sizes.map((s) => saved.get(s.item)?.price);
    const different = new Set(found.map((p) => (fabric ? metreFromPiece(Number(p)) : Number(p))));
    const price = !found.includes(undefined) && different.size === 1 ? [...different][0] : undefined;
    const warnings: Warning[] = [];
    if (found.includes(undefined)) warnings.push("price_missing");
    else if (price === undefined) warnings.push("sizes_cost_different");
    else if (fabric && price >= HIGH_FOR_A_METRE) warnings.push("price_very_high");
    else if (price < (fabric ? LOW_FOR_A_METRE : LOW_FOR_A_PIECE)) warnings.push("price_very_low");
    if (fabric && sizes.some((s) => s.available > LONG_ROLL)) warnings.push("long_roll");
    return { code, fabric, warnings, design: sizes[0]!.design, ...(price !== undefined && { price }) };
  });
  return products.map(({ design, ...product }) => {
    const others = design ? products.filter((p) => p.design === design && p.price !== undefined) : [];
    return product.price !== undefined && others.some((p) => p.price !== product.price)
      ? { ...product, warnings: [...product.warnings, "colours_cost_different" as const] }
      : product;
  });
}
