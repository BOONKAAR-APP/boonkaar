import { setTimeout as sleep } from "node:timers/promises";
import type { Shopify } from "./shopify.js";

/** A page of the website that fills itself with every product carrying one of its tags. */
export interface Category {
  handle: string;
  title: string;
  tags: string[];
}

/** The owner's categories. The website theme links to these handles. */
export const CATEGORIES: readonly Category[] = [
  { handle: "sambalpuri-kurtis", title: "Sambalpuri Kurtis", tags: ["Kurti", "Kurti Set"] },
  { handle: "sambalpuri-long-kurtis", title: "Sambalpuri Long Kurtis", tags: ["Long Kurti"] },
  { handle: "sambalpuri-short-kurtis", title: "Sambalpuri Short Kurtis", tags: ["Short Kurti"] },
  { handle: "sambalpuri-gher-kurtis", title: "Sambalpuri Gher Kurtis", tags: ["Gher Kurti"] },
  { handle: "sambalpuri-dupattas", title: "Sambalpuri Dupattas", tags: ["Sambalpuri Dupatta"] },
  { handle: "sambalpuri-fabrics", title: "Sambalpuri Fabrics", tags: ["Sambalpuri Fabric"] },
  { handle: "mens-jackets", title: "Men’s Jackets", tags: ["Men's Jacket"] },
];

/**
 * Adds a category that is missing and leaves an existing one as it is.
 * It is put on the website only while the website is locked, so customers cannot see it early.
 * Returns whether it is on the website and how many products it holds, drafts included.
 */
export async function ensureCategory(
  shopify: Shopify,
  category: Category,
  websiteLocked: boolean,
  wait: () => Promise<unknown> = () => sleep(3_000),
): Promise<{ onWebsite: boolean; products: number }> {
  let saved = await shopify.readCollection(category.handle);
  if (!saved) {
    await shopify.createCollection(category);
    // Shopify fills a new category in the background.
    await wait();
    saved = await shopify.readCollection(category.handle);
    if (!saved) throw new Error(`Shopify did not keep the category ${category.handle}`);
  }
  if (!saved.onWebsite && websiteLocked) {
    await shopify.putOnWebsite(saved.id);
    saved = (await shopify.readCollection(category.handle)) ?? saved;
  }
  return { onWebsite: saved.onWebsite, products: saved.products };
}
