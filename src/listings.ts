import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type pg from "pg";
import { joinColours } from "./colours.js";
import { inTransaction } from "./db.js";
import { isByLength } from "./length.js";
import { recordStock } from "./stock.js";
import { type SavedProduct, type Shopify, WEBSITE } from "./shopify.js";

/** A product the owner has approved, saved as `listings/<code>/listing.json` beside its photos. */
export interface Listing {
  code: string;
  title: string;
  /** The last part of the product's web address. Must end with the code, so it is never reused. */
  handle: string;
  descriptionHtml: string;
  productType: string;
  tags: string[];
  /** In rupees. */
  price: number;
  sizes: { size: string; pieces: number }[];
  /** What one piece weighs, for the courier. */
  pieceGrams?: number;
  photos: { file: string; alt: string }[];
  /** True once the owner has approved showing it on the website. */
  showOnWebsite?: boolean;
  /** Raised by one when the owner approves a new title or description for a product already added. */
  revision?: number;
  /** The colour's name where this product is shown with the same design in other colours. */
  colour?: string;
  /** The code of a product this one is another colour of. */
  sameAs?: string;
}

/** An approved product and where its photos are kept. */
export interface ListingEntry {
  listing: Listing;
  readPhoto: (file: string) => Promise<Buffer>;
}

/** The one size of a piece that is not made in sizes, such as a saree. */
export const FREE_SIZE = "Free size";
const skuOf = (code: string, size: string) => (size === FREE_SIZE || isByLength(size) ? code : `${code}-${size}`);

export async function readListings(folder: string): Promise<ListingEntry[]> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  return Promise.all(
    entries.filter((e) => e.isDirectory()).map(async ({ name }) => {
      const own = join(folder, name);
      const listing = JSON.parse(await readFile(join(own, "listing.json"), "utf8")) as Listing;
      const problem = listingProblem(listing, name);
      if (problem) throw new Error(`Listing ${name}: ${problem}`);
      return { listing, readPhoto: (file) => readFile(join(own, file)) };
    }),
  );
}

function listingProblem(listing: Listing, folderName: string): string | undefined {
  const sizes = listing.sizes.map((s) => s.size);
  if (listing.code !== folderName) return "the code must match the folder name";
  if (!listing.handle.endsWith(`-${listing.code.toLowerCase()}`)) return "the handle must end with the code";
  if (!Number.isInteger(listing.price) || listing.price <= 0) return "the price must be whole rupees";
  if (!sizes.length || new Set(sizes).size !== sizes.length) return "sizes must be listed once each";
  if (listing.sizes.some((s) => !Number.isInteger(s.pieces) || s.pieces < 1)) {
    return "each size needs at least one piece";
  }
  if (!listing.photos.length) return "at least one photo is needed";
  return undefined;
}

/**
 * Adds the listing if it is missing, then shows it on the website if the owner has approved that.
 * `mayShow` is false when that approval was only for a website customers cannot open, and it is open now.
 */
export async function syncListing(
  pool: pg.Pool,
  shopify: Shopify,
  entry: ListingEntry,
  mayShow: boolean,
  waitForPhotos?: () => Promise<unknown>,
): Promise<{ state: string; problems: string[] }> {
  const { listing } = entry;
  const { rows } = await pool.query("SELECT 1 FROM products WHERE code = $1 AND put_on_website_at IS NOT NULL", [
    listing.code,
  ]);
  // From here on the owner decides in Shopify whether it is shown, so it is only reported.
  if (rows.length) {
    const saved = await shopify.readProduct(listing.handle);
    return { state: saved && isOnWebsite(saved) ? "on_website" : "hidden_by_owner", problems: [] };
  }
  const markShown = () =>
    pool.query("UPDATE products SET put_on_website_at = now() WHERE code = $1", [listing.code]);
  if (listing.showOnWebsite) {
    // An earlier try may have stopped just before it was marked.
    const saved = await shopify.readProduct(listing.handle);
    if (saved && isOnWebsite(saved)) {
      await markShown();
      return { state: "on_website", problems: [] };
    }
  }
  const problems = await addAsDraft(pool, shopify, entry, waitForPhotos);
  if (problems.length) return { state: "needs_checking", problems };
  if (!listing.showOnWebsite) return { state: "hidden_draft_checked", problems };
  if (!mayShow) return { state: "hidden_draft_checked", problems: ["the website is not locked"] };

  const draft = (await shopify.readProduct(listing.handle))!;
  const elsewhere = draft.channels.filter((c) => c !== WEBSITE);
  if (elsewhere.length) return { state: "needs_checking", problems: [`it would also show on ${elsewhere.join(", ")}`] };
  // Only until it is first shown. After that the owner decides on the shop page.
  if (listing.colour) {
    await pool.query("UPDATE products SET colour = $2 WHERE code = $1 AND colour = ''", [listing.code, listing.colour]);
  }
  if (listing.sameAs) await joinColours(pool, listing.code, listing.sameAs);
  await shopify.putOnWebsite(draft.id);
  await shopify.activate(draft.id);
  const saved = await shopify.readProduct(listing.handle);
  if (!saved || !isOnWebsite(saved)) return { state: "needs_checking", problems: ["it is not on the website"] };
  await markShown();
  return { state: "on_website", problems };
}

/**
 * Writes a new approved title and description once. A change the owner makes in Shopify
 * afterwards stays until a newer revision is approved.
 */
export async function syncWords(pool: pg.Pool, shopify: Shopify, listing: Listing): Promise<boolean> {
  const revision = listing.revision ?? 1;
  const { rows } = await pool.query(
    "SELECT 1 FROM products WHERE code = $1 AND listing_revision < $2",
    [listing.code, revision],
  );
  if (!rows.length) return false;
  await shopify.changeWords(listing.handle, listing.title, listing.descriptionHtml);
  await pool.query("UPDATE products SET listing_revision = $2, name = $3 WHERE code = $1", [
    listing.code, revision, listing.title,
  ]);
  return true;
}

function isOnWebsite(product: SavedProduct): boolean {
  return product.status === "ACTIVE" && product.channels.includes(WEBSITE);
}

/**
 * Puts an approved listing in the stock register and adds it to Shopify as a hidden draft.
 * Safe to repeat: a listing that is already in Shopify is only checked, never changed.
 * Returns what is wrong with the draft in Shopify, which is nothing when all is well.
 */
export async function addAsDraft(
  pool: pg.Pool,
  shopify: Shopify,
  { listing, readPhoto }: ListingEntry,
  waitForPhotos: () => Promise<unknown> = () => sleep(3_000),
): Promise<string[]> {
  await addToRegister(pool, listing);
  const { rows } = await pool.query<{ sku: string; size: string; available: number; item: string | null }>(
    `SELECT v.sku, v.size, s.available, v.shopify_inventory_item_id AS item
     FROM variants v JOIN products p ON p.id = v.product_id JOIN stock_levels s ON s.variant_id = v.id
     WHERE p.code = $1 ORDER BY v.id`,
    [listing.code],
  );
  if (rows.some((r) => !r.item)) {
    const photos = await Promise.all(
      listing.photos.map(async ({ file, alt }) => ({
        alt,
        source: await shopify.uploadPhoto(file, await readPhoto(file)),
      })),
    );
    const items = await shopify.saveDraft({ ...listing, photos, variants: rows });
    await inTransaction(pool, async (client) => {
      for (const { sku } of rows) {
        const item = items.get(sku);
        if (!item) throw new Error(`Shopify did not return ${sku}`);
        await client.query("UPDATE variants SET shopify_inventory_item_id = $1 WHERE sku = $2", [item, sku]);
      }
    });
  }

  let problems: string[] = [];
  // Shopify prepares photos after the product is saved, which takes a few seconds.
  for (let attempt = 0; attempt < 10; attempt++) {
    if (attempt) await waitForPhotos();
    const saved = await shopify.readProduct(listing.handle);
    if (!saved) return ["the product is not in Shopify"];
    problems = [];
    if (saved.status !== "DRAFT") problems.push(`status is ${saved.status}`);
    for (const { sku, available } of rows) {
      const variant = saved.variants.find((v) => v.sku === sku);
      if (!variant) problems.push(`${sku} is missing`);
      else {
        if (Number(variant.price) !== listing.price) problems.push(`${sku} costs ${variant.price}`);
        if (variant.pieces !== available) problems.push(`${sku} has ${variant.pieces} pieces`);
        if (!variant.tracked) problems.push(`${sku} is not counted`);
      }
    }
    if (saved.variants.length !== rows.length) problems.push("the number of sizes is different");
    const ready = saved.photos.filter((p) => p === "READY").length;
    if (ready !== listing.photos.length) problems.push(`${ready} photos are ready`);
    if (!problems.length) break;
  }
  return problems;
}

async function addToRegister(pool: pg.Pool, listing: Listing): Promise<void> {
  await inTransaction(pool, async (client) => {
    await client.query("INSERT INTO products (code, name) VALUES ($1, $2) ON CONFLICT (code) DO NOTHING", [
      listing.code,
      listing.title,
    ]);
    for (const { size } of listing.sizes) {
      await client.query(
        `WITH added AS (
           INSERT INTO variants (product_id, sku, size)
           SELECT id, $2, $3 FROM products WHERE code = $1
           ON CONFLICT (sku) DO NOTHING RETURNING id)
         INSERT INTO stock_levels (variant_id) SELECT id FROM added`,
        [listing.code, skuOf(listing.code, size), size],
      );
    }
  });
  for (const { size, pieces } of listing.sizes) {
    const sku = skuOf(listing.code, size);
    // Counted once only: the same reference is never applied twice.
    const result = await recordStock(pool, {
      source: "stock_in", sku, quantity: pieces, reference: "opening",
    });
    if (result.status !== "applied" && result.status !== "duplicate") {
      throw new Error(`Opening stock of ${sku} was not recorded: ${result.status}`);
    }
  }
}
