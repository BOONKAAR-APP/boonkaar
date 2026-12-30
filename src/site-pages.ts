import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type pg from "pg";
import type { Shopify } from "./shopify.js";
import { sameWords } from "./words.js";

/** An information page of the website. Its words are kept in `pages/<name>.html`. */
export type SitePage = { name: string } & (
  /** `template` picks a special layout from the theme, such as the contact form. */
  | { handle: string; title: string; template?: string }
  /** One of Shopify's own policy pages, which checkout links to by itself. */
  | { policy: "REFUND_POLICY" | "SHIPPING_POLICY" | "TERMS_OF_SERVICE" | "CONTACT_INFORMATION" }
);

/** The theme's footer links to these handles, and to every policy. */
export const SITE_PAGES: readonly SitePage[] = [
  { name: "about", handle: "about-us", title: "About Boonkaar" },
  { name: "faqs", handle: "faqs", title: "Common questions" },
  { name: "contact", handle: "contact", title: "Contact us", template: "contact" },
  { name: "returns", policy: "REFUND_POLICY" },
  { name: "delivery", policy: "SHIPPING_POLICY" },
  { name: "terms", policy: "TERMS_OF_SERVICE" },
  { name: "contact-information", policy: "CONTACT_INFORMATION" },
];

/** The words the owner has approved, or undefined while a page is still waiting for approval. */
export async function readSitePage(folder: string, page: SitePage): Promise<string | undefined> {
  try {
    return (await readFile(join(folder, `${page.name}.html`), "utf8")).trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Writes a page to the store when its approved words are new or have changed.
 * It reads the page back and throws if Shopify did not keep the words.
 */
export async function syncSitePage(
  pool: pg.Pool,
  shopify: Shopify,
  page: SitePage,
  body: string,
): Promise<"written" | "unchanged"> {
  const hash = createHash("sha256").update(JSON.stringify([page, body])).digest("hex");
  const { rows } = await pool.query("SELECT written_hash FROM site_pages WHERE name = $1", [page.name]);
  if (rows[0]?.written_hash === hash) return "unchanged";

  const read = async () => ("policy" in page ? shopify.readPolicy(page.policy) : (await shopify.readPage(page.handle))?.body);
  const before = await read();
  if ("policy" in page) await shopify.savePolicy(page.policy, body);
  else await shopify.savePage(page, body);
  if (!sameWords((await read()) ?? "", body)) throw new Error(`Shopify did not keep the words of the page ${page.name}`);

  await pool.query(
    `INSERT INTO site_pages (name, written_hash, replaced_body) VALUES ($1, $2, $3)
     ON CONFLICT (name) DO UPDATE SET written_hash = $2, replaced_body = $3, written_at = now()`,
    [page.name, hash, before ?? null],
  );
  return "written";
}
