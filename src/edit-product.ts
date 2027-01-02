import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type pg from "pg";
import { amount, isByLength, lengthExample, metreFromPiece, metres, pieceFromMetre, readLength, rupees } from "./length.js";
import { esc, html, messagePage, page, SHOP_PATH } from "./shop-html.js";
import type { Shopify } from "./shopify.js";
import { recordStock } from "./stock.js";

export const EDIT_PATH = `${SHOP_PATH}/edit`;
const MOST_PIECES = 999;
const MOST_RUPEES = 500_000;

interface Product {
  code: string;
  name: string;
  fabric: boolean;
  sizes: { sku: string; size: string; available: number; item: string }[];
}

interface Options {
  /** Left out while the store's keys are missing. Then only stock can be changed. */
  shopify?: Shopify;
  onChanged: () => void;
}

/** What the owner typed, by field name. */
type Fields = Record<string, string | undefined>;

/** Lets the owner change the price and the stock of any product. Nothing is saved until the owner taps Yes. */
export function registerEditPages(scope: FastifyInstance, pool: pg.Pool, { shopify, onChanged }: Options): void {
  /**
   * Shopify's own price, because the owner may have changed it there. For fabric it is turned into the
   * price of 1 metre. Empty when the sizes cost different amounts.
   */
  const priceOf = async (product: Product): Promise<string | undefined> => {
    if (!shopify) return undefined;
    try {
      const prices = await shopify.readPrices(product.sizes.map((s) => s.item));
      const different = new Set([...prices.values()].map((p) => (product.fabric ? metreFromPiece(Number(p.price)) : Number(p.price))));
      return different.size === 1 ? String([...different][0]) : "";
    } catch (error) {
      scope.log.error(error, `The price of ${product.code} could not be read`);
      return undefined;
    }
  };

  scope.get(`${EDIT_PATH}/:code`, async (request, reply) => {
    const product = await findProduct(pool, (request.params as { code: string }).code);
    if (!product) return reply.redirect(SHOP_PATH, 303);
    const fields = request.query as Fields;
    const price = await priceOf(product);
    if (fields.check === undefined) return html(reply, formPage(product, price, {}, undefined, fields.saved === "1"));
    const asked = readAnswers(product, price, fields);
    return html(reply, typeof asked === "string" ? formPage(product, price, fields, asked) : questionPage(product, price, asked));
  });

  scope.post(`${EDIT_PATH}/:code`, async (request, reply) => {
    const product = await findProduct(pool, (request.params as { code: string }).code);
    const fields = (request.body ?? {}) as Fields;
    const { once = "" } = fields;
    if (!product || !/^[0-9a-f-]{36}$/.test(once)) return reply.redirect(SHOP_PATH, 303);
    const at = `${EDIT_PATH}/${encodeURIComponent(product.code)}`;

    const typed = fields[priceField(product)];
    if (typed !== undefined && shopify) {
      const price = Number(typed);
      if (!isPrice(price)) return reply.redirect(at, 303);
      try {
        await shopify.changePrice(product.sizes.map((s) => s.item), product.fabric ? pieceFromMetre(price) : price);
      } catch (error) {
        request.log.error(error, `The price of ${product.code} could not be changed`);
        return html(reply.code(502), messagePage("Shopify did not confirm the new price. I did not change the stock. Please go back and look at the price again.", at));
      }
      // A new colour of this design starts with this price.
      await pool.query("UPDATE new_products SET price = $2 WHERE code = $1", [product.code, price]);
    }

    const moved: string[] = [];
    for (const { sku, size } of product.sizes) {
      const was = Number(fields[`was ${sku}`]);
      const now = Number(fields[`now ${sku}`]);
      if (!isCount(was) || !isCount(now) || was === now) continue;
      // `once` belongs to one question, so a second tap on Yes is not counted again.
      const result = await recordStock(pool, {
        source: "correction", sku, change: now - was, expected: was, reference: `page:${once}`,
      });
      if (result.status !== "applied" && result.status !== "duplicate") {
        moved.push(product.fabric ? "the metres" : `size ${size}`);
      }
    }
    onChanged();
    return moved.length
      ? html(reply.code(409), messagePage(`I did not change ${moved.join(" and ")}, because the count changed while you were looking, for example by a sale. Anything else is saved. Please go back and check.`, at))
      : reply.redirect(`${at}?saved=1`, 303);
  });
}

const isCount = (n: number) => Number.isInteger(n) && n >= 0 && n <= MOST_PIECES;
const isPrice = (n: number) => Number.isInteger(n) && n >= 1 && n <= MOST_RUPEES;
/** The unit is in the name, so a page opened before prices were for 1 metre cannot save a wrong one. */
const priceField = (product: Product) => (product.fabric ? "metre_price" : "price");

/** Only sizes that Shopify has too, so the register and the website stay the same. */
async function findProduct(pool: pg.Pool, code: string): Promise<Product | undefined> {
  const { rows } = await pool.query<Product["sizes"][number] & { name: string }>(
    `SELECT p.name, v.sku, v.size, s.available, v.shopify_inventory_item_id AS item
     FROM products p JOIN variants v ON v.product_id = p.id JOIN stock_levels s ON s.variant_id = v.id
     WHERE p.code = $1 AND v.shopify_inventory_item_id IS NOT NULL ORDER BY v.id`, [code]);
  return rows[0] && { code, name: rows[0].name, fabric: rows.some((r) => isByLength(r.size)), sizes: rows };
}

interface Answers {
  /** For 1 metre of fabric or for one piece. Left out when it stays the same. */
  price?: number;
  stock: { sku: string; size: string; was: number; now: number }[];
}

/** Returns what would change, or what is wrong with the answers in the owner's words. */
function readAnswers(product: Product, current: string | undefined, fields: Fields): Answers | string {
  const answers: Answers = { stock: [] };
  const typed = fields[priceField(product)]?.trim() ?? "";
  if (current !== undefined && typed !== current) {
    if (!isPrice(Number(typed))) return `Please write the price in whole rupees, for example ${product.fabric ? 250 : 1499}.`;
    answers.price = Number(typed);
  }
  for (const { sku, size, available } of product.sizes) {
    const text = fields[`stock ${sku}`]?.trim() ?? "";
    const now = !isByLength(size)
      ? text === "" ? NaN : Number(text)
      : /^0+([.,]0+)?\s*m?$/.test(text) ? 0 : readLength(text, "down") ?? NaN;
    if (!isCount(now)) {
      return isByLength(size)
        ? "Please write the metres as a number, for example 12.5. Write 0 if none is left."
        : `Please write the pieces of size ${size} as a number. Write 0 if none is left.`;
    }
    if (now !== available) answers.stock.push({ sku, size, was: available, now });
  }
  return answers;
}

const heading = (product: Product) => `<section><img src="${SHOP_PATH}/photo/${esc(product.code)}" alt="" width="96" height="128">
  <div><h2>${esc(product.name)}</h2><p class="code">${esc(product.code)}</p></div></section>`;

function formPage(product: Product, price: string | undefined, typed: Fields, problem?: string, saved = false): string {
  const { fabric, sizes } = product;
  const stock = ({ sku, size, available }: Product["sizes"][number]) => {
    const value = typed[`stock ${sku}`] ?? String(fabric ? available / 10 : available);
    return fabric
      ? `<label>Metres you have now<span class="hint"><br>Only for this same roll. I count in steps of 10 cm.</span><input name="stock ${esc(sku)}" value="${esc(value)}" inputmode="decimal" maxlength="10" required></label>`
      : `<label>${sizes.length === 1 ? "Pieces you have now" : esc(size)}<input name="stock ${esc(sku)}" value="${esc(value)}" type="number" inputmode="numeric" min="0" max="${MOST_PIECES}" step="1" required></label>`;
  };
  return page(`
    <h1>Change price or stock</h1>
    ${saved ? '<p class="done" role="status"><b>Saved.</b> This is what your website has now. The stock there can take a minute.</p>' : ""}
    ${problem ? `<p class="alert" role="alert">${esc(problem)}</p>` : ""}
    ${heading(product)}
    <form action="${EDIT_PATH}/${encodeURIComponent(product.code)}">
      <input type="hidden" name="check" value="1">
      ${price === undefined
        ? '<p class="alert">I can’t read the price from Shopify just now, so you can change only the stock.</p>'
        : `<label>${fabric ? "Price of 1 metre, in rupees" : "Price in rupees"}${price === "" ? '<span class="hint"><br>The sizes have different prices now. A price here is for all sizes.</span>' : fabric ? '<span class="hint"><br>The website works out the price of every length from this.</span>' : ""}<input name="${priceField(product)}" value="${esc(typed[priceField(product)] ?? price)}" inputmode="numeric" maxlength="10"></label>`}
      ${sizes.length > 1 ? `<h2 class="top">Pieces you have now</h2><p class="hint">Count only the pieces kept for online sale. Write 0 if none is left.</p><div class="pieces">${sizes.map(stock).join("")}</div>` : sizes.map(stock).join("")}
      <button class="yes">Next</button>
    </form>
    <a class="no" href="${SHOP_PATH}">Go back</a>`);
}

function questionPage(product: Product, current: string | undefined, { price, stock }: Answers): string {
  const at = `${EDIT_PATH}/${encodeURIComponent(product.code)}`;
  if (price === undefined && !stock.length) return messagePage("Nothing is different, so I changed nothing.", at);
  const per = product.fabric ? " of 1 metre" : "";
  const old = Number(current);
  const big = price !== undefined && old > 0 && (price >= old * 2 || price <= old / 2);
  return page(`
    <h1>Is this right?</h1>
    ${heading(product)}
    <dl>
      ${price === undefined ? "" : `<dt>Price${per}</dt><dd class="big">${old ? `${rupees(old)} → ` : ""}<b>${rupees(price)}</b>${product.fabric ? `<small>${lengthExample(price)}</small>` : ""}</dd>`}
      ${stock.map((s) => `<dt>${product.fabric ? "Metres" : product.sizes.length === 1 ? "Pieces" : `Size ${esc(s.size)}`}</dt><dd class="big">${product.fabric ? metres(s.was) : s.was} → <b>${amount(s.now, s.size)}</b></dd>`).join("")}
    </dl>
    ${big ? '<p class="alert"><b>This is a big price change.</b> Please check that it is right.</p>' : ""}
    <form method="post" action="${at}">
      <input type="hidden" name="once" value="${randomUUID()}">
      ${price === undefined ? "" : `<input type="hidden" name="${priceField(product)}" value="${price}">`}
      ${stock.map((s) => `<input type="hidden" name="was ${esc(s.sku)}" value="${s.was}"><input type="hidden" name="now ${esc(s.sku)}" value="${s.now}">`).join("")}
      <button class="yes">Yes, change it on my website</button>
    </form>
    <a class="no" href="${at}">No, go back</a>`);
}
