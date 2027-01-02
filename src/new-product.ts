import { randomUUID } from "node:crypto";
import multipart from "@fastify/multipart";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type pg from "pg";
import sharp from "sharp";
import { coloursOf, joinColours } from "./colours.js";
import { inTransaction } from "./db.js";
import { isByLength, metres, readLength, TEN_CM } from "./length.js";
import { FREE_SIZE, type Listing, type ListingEntry, syncListing } from "./listings.js";
import { esc, html, messagePage, page, SHOP_PATH } from "./shop-html.js";
import type { Shopify } from "./shopify.js";

const NEW_PATH = `${SHOP_PATH}/new`;
const MAX_PHOTOS = 8;
const MAX_PHOTO_BYTES = 25 * 1024 * 1024;
/** Longest side of a saved photo. The website never shows one larger than this. */
const PHOTO_SIDE = 2048;
const BLURRY_BELOW = 900;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

// The server is small, so photos are worked on one at a time.
sharp.cache(false);
sharp.concurrency(1);

const NUMBERS = ["34", "36", "38", "40", "42", "44", "46", "48", "50"];
const LETTERS = ["S", "M", "L", "XL", "XXL"];

interface Kind {
  label: string;
  example: string;
  included: string;
  sizes: string[];
  /** The website's categories fill themselves from these tags. */
  tags: string[];
  /** No longer offered for new products, but kept for the ones already saved. */
  old?: true;
}

const kurti = (label: string, example: string, ...type: string[]): Kind =>
  ({ label, example, included: "1 kurti", sizes: [...NUMBERS, ...LETTERS], tags: ["Sambalpuri", ...type, "Kurti"] });

const KINDS: Record<string, Kind> = {
  long_kurti: kurti("Long kurti", "Green Sambalpuri Cotton Long Kurti", "Long Kurti"),
  short_kurti: kurti("Short kurti", "Blue Sambalpuri Cotton Short Kurti", "Short Kurti"),
  gher_kurti: kurti("Gher kurti", "Red Sambalpuri Cotton Gher Kurti", "Gher Kurti"),
  kurti: { ...kurti("Sambalpuri kurti", "Green Sambalpuri Cotton Kurti Set"), included: "Kurti, pants and dupatta", old: true },
  saree: { label: "Sambalpuri saree", example: "Red Sambalpuri Cotton Saree", included: "Saree", sizes: [FREE_SIZE], tags: ["Sambalpuri", "Sambalpuri Saree"], old: true },
  dupatta: { label: "Sambalpuri dupatta", example: "Yellow Sambalpuri Dupatta", included: "Dupatta", sizes: [FREE_SIZE], tags: ["Sambalpuri", "Sambalpuri Dupatta"] },
  fabric: { label: "Sambalpuri fabric, sold by length", example: "Maroon Sambalpuri Cotton Fabric", included: "Fabric in one piece, cut to the length you choose", sizes: [TEN_CM], tags: ["Sambalpuri", "Sambalpuri Fabric"] },
  jacket: { label: "Men’s jacket", example: "Navy Men’s Jacket", included: "Jacket", sizes: [...NUMBERS, ...LETTERS], tags: ["Men's Jacket"] },
};

interface NewProduct {
  id: string;
  version: number;
  state: "draft" | "adding" | "failed" | "hidden" | "on_website";
  category: string;
  title: string;
  included: string;
  fabric: string;
  colour: string;
  details: string;
  /** For one piece, which is 10 cm of fabric. */
  price: number | null;
  /** Fabric only. */
  metre_grams: number | null;
  sizes: { size: string; pieces: number }[];
  code: string | null;
  /** The product this one is another colour of. */
  same_as: string | null;
  show: boolean;
}

export interface NewProductOptions {
  /** Starts adding approved products. */
  wake: () => void;
}

/** What a new colour starts with: everything typed for the first one except its colour, length and photos. */
async function anotherColour(pool: pg.Pool, code: string): Promise<Prefill | undefined> {
  const { rows } = await pool.query<Prefill>(
    `SELECT p.code AS same_as, p.name AS title, p.colour AS first_colour, coalesce(n.category, 'kurti') AS category,
       n.included, coalesce(n.fabric, '') AS fabric, coalesce(n.details, '') AS details, n.price, n.metre_grams
     FROM products p LEFT JOIN new_products n ON n.code = p.code WHERE p.code = $1`, [code]);
  return rows[0];
}
interface Prefill extends Pick<NewProduct, "category" | "title" | "fabric" | "details" | "price" | "metre_grams"> {
  same_as: string;
  first_colour: string;
  included: string | null;
}

export async function mainPhoto(pool: pg.Pool, code: string): Promise<Buffer | undefined> {
  const { rows } = await pool.query<{ photo: Buffer }>(
    `SELECT photo FROM new_product_photos JOIN new_products ON id = product_id WHERE code = $1 ORDER BY position LIMIT 1`, [code]);
  return rows[0] && sharp(rows[0].photo).resize({ width: 400, withoutEnlargement: true }).jpeg().toBuffer();
}

/** Everything the owner still has to look at: previews not yet approved, and products not yet on the website. */
export async function unfinishedProducts(pool: pg.Pool): Promise<{ id: string; title: string; label: string }[]> {
  const labels: Record<string, string> = {
    draft: "Waiting for your Yes", adding: "Being added now", failed: "Needs another try", hidden: "Hidden from customers",
  };
  const { rows } = await pool.query<{ id: string; title: string; state: string }>(
    "SELECT id, title, state FROM new_products WHERE state <> 'on_website' ORDER BY created_at DESC LIMIT 30");
  return rows.map(({ id, title, state }) => ({ id, title, label: labels[state]! }));
}

async function find(pool: pg.Pool, id: string): Promise<(NewProduct & { photos: number[] }) | undefined> {
  if (!UUID.test(id)) return undefined;
  const { rows } = await pool.query<NewProduct & { photos: number[] }>(
    `SELECT *, ARRAY(SELECT position FROM new_product_photos WHERE product_id = id ORDER BY position) AS photos
     FROM new_products WHERE id = $1`, [id]);
  return rows[0];
}

export function registerNewProductPages(scope: FastifyInstance, pool: pg.Pool, { wake }: NewProductOptions): void {
  void scope.register(multipart, { limits: { files: MAX_PHOTOS, fileSize: MAX_PHOTO_BYTES, fields: 40, fieldSize: 5_000 } });

  scope.get(`${NEW_PATH}/photos.js`, async (_request, reply) => reply.type("text/javascript; charset=utf-8").send(SMALLER_PHOTOS));

  scope.get(NEW_PATH, async (request, reply) => {
    const { category = "", same_as } = request.query as { category?: string; same_as?: string };
    const first = same_as ? await anotherColour(pool, same_as) : undefined;
    if (first) return html(reply, formPage(first.category, randomUUID(), undefined, first));
    if (Object.hasOwn(KINDS, category)) return html(reply, formPage(category, randomUUID()));
    return html(reply, page(`
      <h1>What are you adding?</h1>
      ${Object.entries(KINDS).filter(([, kind]) => !kind.old).map(([key, kind]) => `<a class="yes" href="${NEW_PATH}?category=${key}">${kind.label}</a>`).join("")}
      <a class="no" href="${SHOP_PATH}">Go back</a>`));
  });

  scope.get(`${NEW_PATH}/:id`, async (request, reply) => {
    const product = await find(pool, idOf(request));
    if (!product) return html(reply.code(404), messagePage("I can't find that product. It may have been deleted."));
    return html(reply, product.state === "draft" ? await previewPage(pool, product) : progressPage(product));
  });

  scope.get(`${NEW_PATH}/:id/edit`, async (request, reply) => {
    const product = await find(pool, idOf(request));
    if (product?.state !== "draft") return reply.redirect(`${NEW_PATH}/${idOf(request)}`, 303);
    return html(reply, formPage(product.category, product.id, product, product.same_as ? await anotherColour(pool, product.same_as) : undefined));
  });

  scope.get(`${NEW_PATH}/:id/photo/:position`, async (request, reply) => {
    const { position } = request.params as { position: string };
    const { rows } = UUID.test(idOf(request)) && /^\d{1,2}$/.test(position)
      ? await pool.query<{ photo: Buffer }>("SELECT photo FROM new_product_photos WHERE product_id = $1 AND position = $2", [idOf(request), position])
      : { rows: [] };
    return rows[0] ? reply.type("image/jpeg").send(rows[0].photo) : reply.code(404).send();
  });

  // Saves what was typed, complete or not, so nothing is lost. The preview says what is missing.
  scope.post(`${NEW_PATH}/:id`, async (request, reply) => {
    const id = idOf(request);
    if (!UUID.test(id) || !request.isMultipart()) return reply.redirect(SHOP_PATH, 303);
    const fields: Record<string, string> = {};
    const main: Buffer[] = [];
    const more: Buffer[] = [];
    try {
      for await (const part of request.parts()) {
        if (part.type === "field") fields[part.fieldname] = String(part.value).trim();
        else {
          const file = await part.toBuffer();
          // A photo box left empty still arrives, as a file with nothing in it.
          if (file.length) (part.fieldname === "main" ? main : more).push(await cleanPhoto(file));
        }
      }
    } catch (error) {
      request.log.warn(error, "A product photo could not be read");
      return html(reply.code(400), messagePage(
        `I couldn't open one of the photos, so nothing was saved. Please go back and use up to ${MAX_PHOTOS} normal photos (JPG or PNG).`,
        `${NEW_PATH}/${id}`));
    }
    const { category = "" } = fields;
    if (!Object.hasOwn(KINDS, category)) return reply.redirect(NEW_PATH, 303);
    const text = (name: string, most: number) => (fields[name] ?? "").replace(/\r/g, "").slice(0, most);
    const whole = (value: string | undefined, most: number) =>
      value && /^\d{1,6}$/.test(value) && Number(value) >= 1 && Number(value) <= most ? Number(value) : undefined;
    const sizes = KINDS[category]!.sizes.flatMap((size) => {
      const pieces = isByLength(size) ? readLength(fields.metres, "down") : whole(fields[`pieces ${size}`], 999);
      return pieces ? [{ size, pieces }] : [];
    });
    const sameAs = fields.same_as && (await anotherColour(pool, fields.same_as))?.same_as;
    await inTransaction(pool, async (client) => {
      const saved = await client.query(
        `INSERT INTO new_products (id, category, title, included, fabric, colour, details, price, sizes, metre_grams, same_as)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (id) DO UPDATE SET version = new_products.version + 1, category = $2, title = $3, included = $4,
           fabric = $5, colour = $6, details = $7, price = $8, sizes = $9, metre_grams = $10, same_as = $11
         WHERE new_products.state = 'draft'`,
        [id, category, text("title", 120).replace(/\s+/g, " "), text("included", 200), text("fabric", 100), text("colour", 100),
          text("details", 2_000), whole(fields.price, 500_000) ?? null, JSON.stringify(sizes),
          category === "fabric" ? whole(fields.grams, 5_000) ?? null : null, sameAs || null]);
      if (!saved.rowCount) return;
      // The first product may have been added before colours were asked for.
      if (sameAs && fields.first_colour) {
        await client.query("UPDATE products SET colour = $2 WHERE code = $1 AND colour = ''", [sameAs, text("first_colour", 100)]);
      }
      // A new main photo replaces the first one, and new other photos replace all the others.
      if (main.length) await client.query("DELETE FROM new_product_photos WHERE product_id = $1 AND position = 1", [id]);
      if (more.length) await client.query("DELETE FROM new_product_photos WHERE product_id = $1 AND position > 1", [id]);
      const photos = [...main.slice(0, 1).map((photo) => [1, photo] as const), ...more.map((photo, i) => [i + 2, photo] as const)];
      for (const [position, photo] of photos) {
        await client.query("INSERT INTO new_product_photos (product_id, position, photo) VALUES ($1, $2, $3)", [id, position, photo]);
      }
    });
    return reply.redirect(`${NEW_PATH}/${id}`, 303);
  });

  scope.post(`${NEW_PATH}/:id/approve`, async (request, reply) => {
    const { version, show } = (request.body ?? {}) as Record<string, string>;
    const product = await find(pool, idOf(request));
    if (!product) return reply.redirect(SHOP_PATH, 303);
    const back = `${NEW_PATH}/${product.id}`;
    if (product.state === "draft") {
      if (missing(product).length) return reply.redirect(back, 303);
      if (Number(version) !== product.version) {
        return html(reply.code(409), messagePage("This product was changed after you opened the preview. Please look at it again.", back));
      }
      await inTransaction(pool, async (client) => {
        // Two approvals at the same moment must not take the same code.
        await client.query("SELECT pg_advisory_xact_lock(hashtext('new product code'))");
        await client.query(
          `UPDATE new_products SET state = 'adding', show = $3, approved_at = now(), code = (
             SELECT 'BK-' || lpad((coalesce(max(substring(code FROM 4)::integer), 0) + 1)::text, 3, '0')
             FROM (SELECT code FROM products UNION ALL SELECT code FROM new_products WHERE code IS NOT NULL) used)
           WHERE id = $1 AND version = $2 AND state = 'draft'`,
          [product.id, product.version, show === "yes"]);
      });
    } else {
      // Another try after a problem, or showing a product that was added hidden.
      await pool.query(
        `UPDATE new_products SET state = 'adding', show = show OR $2 WHERE id = $1 AND state IN ('failed', 'hidden')`,
        [product.id, show === "yes"]);
    }
    wake();
    return reply.redirect(back, 303);
  });

  scope.post(`${NEW_PATH}/:id/delete`, async (request, reply) => {
    if (UUID.test(idOf(request))) await pool.query("DELETE FROM new_products WHERE id = $1 AND state = 'draft'", [idOf(request)]);
    return reply.redirect(SHOP_PATH, 303);
  });
}

const idOf = (request: FastifyRequest) => (request.params as { id: string }).id;

/** Turns a photo upright, makes it small enough, and drops hidden data such as where it was taken. */
const cleanPhoto = (photo: Buffer) =>
  sharp(photo, { limitInputPixels: 120_000_000 }).rotate()
    .resize({ width: PHOTO_SIDE, height: PHOTO_SIDE, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#fff" }).jpeg({ quality: 90 }).toBuffer();

function missing(product: NewProduct & { photos: number[] }): string[] {
  const fabric = product.category === "fabric";
  return [
    !product.title && "the name",
    !product.price && (fabric ? "the price of 10 cm in whole rupees" : "the price in whole rupees"),
    !product.sizes.length && (fabric ? "the length you have, from 0.1 to 99.9 metres" : "the number of pieces"),
    product.same_as && !product.colour && "the colour",
    !product.photos.includes(1) && "the main photo",
  ].filter((m): m is string => Boolean(m));
}

/** The approved product in the form the rest of the app adds to Shopify. */
export function toListing(product: Omit<NewProduct, "code"> & { code: string; photos: number[] }): Listing {
  const { code, title } = product;
  const kind = KINDS[product.category]!;
  const isSet = kind.tags.at(-1) === "Kurti" && /,|\band\b|&/i.test(product.included);
  const words = title.normalize("NFKD").toLowerCase().replace(/[’']/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80).replace(/-+$/, "");
  return {
    code,
    title,
    handle: `${words || product.category}-${code.toLowerCase()}`,
    descriptionHtml: descriptionOf(product),
    productType: isSet ? "Kurti Set" : kind.tags.at(-1)!,
    tags: isSet ? [...kind.tags.slice(0, -1), "Kurti Set"] : kind.tags,
    price: product.price!,
    sizes: product.sizes,
    ...(product.metre_grams && { pieceGrams: product.metre_grams / 10 }),
    photos: product.photos.map((position, i) => ({ file: `${code.toLowerCase()}-${position}.jpg`, alt: i ? `${title}, photo ${i + 1}` : title })),
    showOnWebsite: product.show,
  };
}

function descriptionOf(product: Pick<NewProduct, "included" | "fabric" | "colour" | "details">): string {
  const paragraphs = product.details.split(/\n+/).map((p) => p.trim()).filter(Boolean).map((p) => `<p>${esc(p)}</p>`);
  const facts = [["You get", product.included], ["Fabric", product.fabric], ["Colour", product.colour]]
    .filter(([, value]) => value).map(([name, value]) => `<li><strong>${name}:</strong> ${esc(value!)}</li>`);
  return paragraphs.join("") + (facts.length ? `<ul>${facts.join("")}</ul>` : "");
}

/**
 * Adds approved products to Shopify, one at a time. Call it again after a restart and
 * it carries on, because every step is safe to repeat.
 */
export function startAdding(
  pool: pg.Pool,
  shopify: Shopify,
  log: { error: (error: unknown, message: string) => void },
  states: Map<string, string>,
  waitForPhotos?: () => Promise<unknown>,
  /** Called after each product, so its colours reach the website at once. */
  onAdded: () => void = () => {},
): { wake: () => void; idle: () => Promise<void> } {
  let running: Promise<void> = Promise.resolve();
  const addAll = async () => {
    const { rows } = await pool.query<{ id: string }>("SELECT id FROM new_products WHERE state = 'adding' ORDER BY approved_at");
    for (const { id } of rows) await add(id);
  };
  const add = async (id: string) => {
    // During an update two copies of the app run for a moment. Only one may add a product.
    const lock = await pool.connect();
    try {
      await lock.query("SELECT pg_advisory_lock(hashtext($1))", [id]);
      const product = await find(pool, id);
      if (product?.state !== "adding" || !product.code) return;
      const listing = toListing({ ...product, code: product.code });
      const entry: ListingEntry = {
        listing,
        readPhoto: async (file) => {
          const position = product.photos[listing.photos.findIndex((p) => p.file === file)];
          const { rows } = await pool.query<{ photo: Buffer }>(
            "SELECT photo FROM new_product_photos WHERE product_id = $1 AND position = $2", [id, position]);
          return rows[0]!.photo;
        },
      };
      let state = "failed";
      try {
        const result = await syncListing(pool, shopify, entry, true, waitForPhotos);
        if (result.problems.length) log.error({ code: product.code, problems: result.problems }, "The new product in Shopify is not right");
        else state = result.state === "on_website" ? "on_website" : "hidden";
        if (state !== "failed") {
          await pool.query("UPDATE products SET colour = $2 WHERE code = $1 AND colour = ''", [product.code, product.colour]);
          if (product.same_as) {
            await joinColours(pool, product.code, product.same_as);
            // Joined once only, so taking it out of the group later is final.
            await pool.query("UPDATE new_products SET same_as = NULL WHERE id = $1", [id]);
          }
          onAdded();
        }
      } catch (error) {
        log.error(error, `New product ${product.code} could not be added`);
      }
      await pool.query("UPDATE new_products SET state = $2 WHERE id = $1", [id, state]);
      states.set(product.code, state);
    } finally {
      // Closing the connection also lets go of the lock.
      lock.release(true);
    }
  };
  const wake = () => {
    running = running.then(addAll).catch((error: unknown) => log.error(error, "New products could not be added"));
  };
  return { wake, idle: () => running };
}

/** `first` is the product this one is another colour of. */
function formPage(category: string, id: string, saved?: NewProduct & { photos: number[] }, first?: Prefill): string {
  const start = saved ?? first;
  const kind = KINDS[category]!;
  const field = (name: string, label: string, value: string, hint = "", extra = "") =>
    `<label>${label}${hint ? `<span class="hint"><br>${hint}</span>` : ""}<input name="${name}" value="${esc(value)}" ${extra}></label>`;
  const pieces = (size: string) => {
    const now = saved?.sizes.find((s) => s.size === size)?.pieces ?? "";
    return `<label>${size === FREE_SIZE ? "How many pieces?" : esc(size)}<input name="pieces ${size}" value="${now}" type="number" inputmode="numeric" min="0" max="999" step="1"${size === FREE_SIZE ? " required" : ""}></label>`;
  };
  const fabric = category === "fabric";
  const length = saved?.sizes.find((s) => isByLength(s.size))?.pieces;
  const numbers = kind.sizes.filter((s) => NUMBERS.includes(s));
  const letters = kind.sizes.filter((s) => LETTERS.includes(s));
  const hasPhotos = Boolean(saved?.photos.includes(1));
  return page(`
    <h1>${first ? "Add another colour" : saved ? "Change this product" : "Add a product"}</h1>
    <p>${first ? `The same design as ${esc(first.title)}. I filled in what is the same. Please check it and change what is different.` : `${kind.label}.`} Nothing goes on your website until you see it and say yes.</p>
    <form method="post" action="${NEW_PATH}/${id}" enctype="multipart/form-data" data-photos>
      <input type="hidden" name="category" value="${category}">
      ${first ? `<input type="hidden" name="same_as" value="${esc(first.same_as)}">
      ${field("colour", "Colour of this one", saved?.colour ?? "", "Customers tap this name. For example: Blue", 'required maxlength="100"')}
      ${first.first_colour ? "" : field("first_colour", `Colour of the first one, ${esc(first.title)}`, "", "For example: Red", 'maxlength="100"')}` : ""}
      <label>Main photo<span class="hint"><br>${hasPhotos ? "Leave empty to keep the photo you have." : "The first photo customers see. Show the full piece."}</span>
        <input type="file" name="main" accept="image/jpeg,image/png,image/webp"${hasPhotos ? "" : " required"}></label>
      <label>More photos<span class="hint"><br>${saved && saved.photos.length > 1 ? "Leave empty to keep these photos. New ones replace them all." : `Up to ${MAX_PHOTOS - 1}. You can leave this empty.`}</span>
        <input type="file" name="more" accept="image/jpeg,image/png,image/webp" multiple></label>
      ${field("title", "Name", start?.title ?? "", first ? "Change the colour in the name, if it has one." : `For example: ${kind.example}`, 'required maxlength="120"')}
      ${field("price", fabric ? "Price of 10 cm, in rupees" : "Price in rupees", start?.price ? String(start.price) : "", fabric ? "For example, 25 for 10 cm means ₹250 a metre." : "", 'required type="number" inputmode="numeric" min="1" max="500000" step="1"')}
      ${numbers.length ? `<h2 class="top">Pieces in each size</h2><p class="hint">Leave a size empty if you don’t have it. Count only the pieces kept for online sale.</p>
        <div class="pieces">${numbers.map(pieces).join("")}</div>
        <details${saved?.sizes.some((s) => LETTERS.includes(s.size)) ? " open" : ""}><summary>Sizes S, M, L, XL, XXL</summary><div class="pieces">${letters.map(pieces).join("")}</div></details>`
        : fabric
          ? field("metres", "How many metres do you have?", length ? String(length / 10) : "", "Measure the real length of this roll, for example 12.5. Add each roll as its own product, so every customer gets one uncut piece.", 'required inputmode="decimal" maxlength="10"')
            + field("grams", "Weight of 1 metre, in grams", start?.metre_grams ? String(start.metre_grams) : "", "The courier needs this. You can weigh the whole roll and divide by its metres.", 'type="number" inputmode="numeric" min="1" max="5000" step="1"')
          : pieces(FREE_SIZE)}
      ${field("included", "What does the customer get?", start?.included ?? kind.included, "", 'maxlength="200"')}
      ${field("fabric", "Fabric", start?.fabric ?? "", fabric ? "For example: Cotton, 44 inches wide" : "For example: Cotton", 'maxlength="100"')}
      ${first ? "" : field("colour", "Colour", saved?.colour ?? "", "For example: Red and black", 'maxlength="100"')}
      <label>Anything else to tell customers?<span class="hint"><br>You can leave this empty.</span><textarea name="details" maxlength="2000">${esc(start?.details ?? "")}</textarea></label>
      <button class="yes">Show me the preview</button>
    </form>
    <a class="no" href="${saved ? `${NEW_PATH}/${id}` : SHOP_PATH}">Go back</a>
    <script src="${NEW_PATH}/photos.js" defer></script>`);
}

async function previewPage(pool: pg.Pool, product: NewProduct & { photos: number[] }): Promise<string> {
  const at = `${NEW_PATH}/${product.id}`;
  const lacks = missing(product);
  const fabric = product.category === "fabric";
  const main = product.photos.includes(1)
    ? await sharp((await pool.query<{ photo: Buffer }>("SELECT photo FROM new_product_photos WHERE product_id = $1 AND position = 1", [product.id])).rows[0]!.photo).metadata()
    : undefined;
  const together = product.same_as ? await coloursOf(pool, product.same_as) : [];
  const small = main && Math.max(main.width, main.height) < BLURRY_BELOW;
  const handmade = /hand\s*-?\s*(loom|wo?ve|weav|made)/i.test([product.title, product.fabric, product.included, product.details].join(" "));
  const approve = (show: string, label: string, look: string) => `<form method="post" action="${at}/approve">
    <input type="hidden" name="version" value="${product.version}"><input type="hidden" name="show" value="${show}"><button class="${look}">${label}</button></form>`;
  return page(`
    <h1>Is this right?</h1>
    ${lacks.length ? `<p class="alert" role="alert"><b>Still missing:</b> ${lacks.join(", ")}. Tap “Change something” to add it.</p>` : "<p>These photos and words go on the product page. Nothing is on your website yet.</p>"}
    ${small ? '<p class="alert">The main photo is small, so it may look blurry on the website.</p>' : ""}
    ${handmade ? '<p class="alert">You wrote that this is handmade or handloom. Use these words only if you can prove it with a supplier’s bill or a Handloom Mark.</p>' : ""}
    <div class="shots">${product.photos.map((p) => `<img src="${at}/photo/${p}?v=${product.version}" alt="Photo ${p}">`).join("")}</div>
    <h2 class="top">${esc(product.title)}</h2>
    <p class="big">${product.price ? `₹${product.price.toLocaleString("en-IN")}${fabric ? ` for 10 cm, which is ₹${(product.price * 10).toLocaleString("en-IN")} a metre` : ""}` : ""}</p>
    <div class="words">${descriptionOf(product)}</div>
    ${together.length ? `<p class="done">Shown together with: ${together.map((c) => esc(c.colour || c.name)).join(", ")}</p>` : ""}
    <dl><dt>Category</dt><dd>${KINDS[product.category]!.label}</dd>
      <dt>${fabric ? "Length" : "Pieces"} for online sale</dt><dd>${product.sizes.map((s) => (fabric ? metres(s.pieces) : `${esc(s.size)}: ${s.pieces}`)).join("<br>")}</dd>
      ${fabric ? `<dt>Weight of 1 metre</dt><dd>${product.metre_grams ? `${product.metre_grams} grams` : "Not written yet. The courier needs it."}</dd>` : ""}</dl>
    ${lacks.length ? "" : approve("yes", "Yes, put it on my website", "yes") + approve("no", "Add it, but keep it hidden", "no")}
    <a class="no" style="margin-top:12px" href="${at}/edit">Change something</a>
    <form method="post" action="${at}/delete"><button class="plain">Delete this product</button></form>`);
}

function progressPage(product: NewProduct): string {
  const at = `${NEW_PATH}/${product.id}`;
  const again = (show: string, label: string) => `<form method="post" action="${at}/approve"><input type="hidden" name="show" value="${show}"><button class="yes">${label}</button></form>`;
  const name = `<p class="big">${esc(product.title)} <span class="code">${esc(product.code ?? "")}</span></p>`;
  const home = `<a class="no" href="${SHOP_PATH}">Go to the shop page</a>`;
  const colour = `<a class="no" style="margin-bottom:12px" href="${NEW_PATH}?same_as=${esc(product.code ?? "")}">Add another colour of this design</a>`;
  if (product.state === "adding") {
    return page(`<h1>Adding it now</h1>${name}<p>This can take a minute. This page checks by itself.</p>${home}`, 4);
  }
  if (product.state === "failed") {
    return page(`<h1>It isn’t finished</h1>${name}<p class="alert" role="alert">Something went wrong while adding it to Shopify. Your photos and details are safe, and it won’t be added twice.</p>${again("no", "Try again")}${home}`);
  }
  if (product.state === "hidden") {
    return page(`<h1>Added, and hidden</h1>${name}<p>It is in Shopify, but customers can’t see it.</p>${again("yes", "Put it on my website")}${colour}${home}`);
  }
  return page(`<h1>It’s on your website</h1>${name}<p class="done" role="status">You can now record its shop sales on the shop page too.</p>
    ${colour}<a class="yes" href="${NEW_PATH}">Add another product</a>${home}`);
}

/** Makes photos smaller on the phone before sending, so it works on a slow connection. The server also accepts them as they are. */
const SMALLER_PHOTOS = `
const form = document.querySelector("form[data-photos]");
const button = form.querySelector("button");
const label = button.textContent;
const smaller = async (file) => {
  try {
    const photo = await createImageBitmap(file, { imageOrientation: "from-image" });
    const scale = Math.min(1, ${PHOTO_SIDE} / Math.max(photo.width, photo.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(photo.width * scale);
    canvas.height = Math.round(photo.height * scale);
    const pen = canvas.getContext("2d");
    pen.fillStyle = "#fff";
    pen.fillRect(0, 0, canvas.width, canvas.height);
    pen.drawImage(photo, 0, 0, canvas.width, canvas.height);
    photo.close();
    const made = await new Promise((done) => canvas.toBlob(done, "image/jpeg", 0.92));
    return made && made.size < file.size ? new File([made], "photo.jpg", { type: "image/jpeg" }) : file;
  } catch { return file; }
};
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (button.disabled) return;
  button.disabled = true;
  button.textContent = "Saving, please wait…";
  try {
    for (const input of form.querySelectorAll("input[type=file]")) {
      const files = new DataTransfer();
      for (const file of input.files) files.items.add(await smaller(file));
      input.files = files.files;
    }
  } catch {}
  form.submit();
});
addEventListener("pageshow", () => { button.disabled = false; button.textContent = label; });
`;
