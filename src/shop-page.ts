import { createHmac, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { coloursOf, joinColours, leaveColours } from "./colours.js";
import { checkProducts, type ProductCheck, warningText } from "./check-products.js";
import { EDIT_PATH, registerEditPages } from "./edit-product.js";
import { amount, isByLength, metres, nameWithSize, readLength } from "./length.js";
import { mainPhoto, type NewProductOptions, registerNewProductPages, unfinishedProducts } from "./new-product.js";
import { esc, html, messagePage, page, SHOP_PATH } from "./shop-html.js";
import type { Shopify } from "./shopify.js";
import { recordStock, undoMovement } from "./stock.js";

const COOKIE = "boonkaar_shop";
const STAY_LOGGED_IN_S = 30 * 24 * 60 * 60;
const MIN_PASSWORD = 10;
/** Wrong passwords allowed in the time below, from everyone together. People already logged in are not affected. */
const MAX_WRONG = 10;
const WRONG_FOR_MS = 15 * 60_000;
const PRICE_WAIT_MS = 4_000;

export interface ShopPageOptions {
  password: string;
  /** Called after a change is saved, so the website count follows at once. */
  onChanged: () => void;
  /** Where prices are kept. Left out while the store's keys are missing. */
  shopify?: Shopify;
  /** Left out while products cannot be added to Shopify. */
  newProducts?: NewProductOptions;
}

/** Returns nothing until a long enough password has been added. */
export function shopPassword(env = process.env): string | undefined {
  const password = env.SHOP_PAGE_PASSWORD?.trim();
  return password && password.length >= MIN_PASSWORD ? password : undefined;
}

type Kind = "shop_sale" | "stock_in";
const isKind = (value: unknown): value is Kind => value === "shop_sale" || value === "stock_in";

/** The owner's private page for recording shop sales and new stock from a phone. */
export function registerShopPage(app: FastifyInstance, pool: pg.Pool, { password, onChanged, shopify, newProducts }: ShopPageOptions): void {
  // Changing the password logs everyone out, because the key comes from it.
  const key = scryptSync(password, "boonkaar-shop-page", 32);
  const sign = (text: string) => createHmac("sha256", key).update(text).digest();
  const passwordMark = sign(`password:${password}`);
  let wrong: number[] = [];

  const loggedIn = (request: FastifyRequest): boolean => {
    const value = request.headers.cookie?.split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
    const [until, mark] = value?.split(".") ?? [];
    if (!until || !mark || !(Number(until) > Date.now())) return false;
    const given = Buffer.from(mark, "hex");
    const expected = sign(`until:${until}`);
    return given.length === expected.length && timingSafeEqual(given, expected);
  };
  const setCookie = (reply: FastifyReply, value: string, seconds: number) =>
    reply.header("set-cookie", `${COOKIE}=${value}; Path=${SHOP_PATH}; Max-Age=${seconds}; HttpOnly; Secure; SameSite=Lax`);

  app.register(async (scope) => {
    scope.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string", bodyLimit: 4_096 },
      (_request, body, done) => done(null, Object.fromEntries(new URLSearchParams(body as string))));

    scope.addHook("onRequest", async (request, reply) => {
      reply.headers({
        "cache-control": "no-store",
        "x-robots-tag": "noindex",
        "referrer-policy": "same-origin",
        "x-content-type-options": "nosniff",
        "content-security-policy":
          "default-src 'none'; img-src 'self'; script-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      });
      // A form on someone else's website must not be able to change stock.
      if (request.method === "POST" && request.headers["sec-fetch-site"] !== undefined
        && request.headers["sec-fetch-site"] !== "same-origin") return reply.code(403).send();
      if (request.method === "POST" && request.headers.origin !== undefined
        && URL.parse(request.headers.origin)?.host !== request.headers.host) return reply.code(403).send();
      const open = request.url === `${SHOP_PATH}/login` || request.url === `${SHOP_PATH}/logo.svg`;
      if (!open && !loggedIn(request)) return html(reply, loginPage());
    });

    scope.get(`${SHOP_PATH}/logo.svg`, async (_request, reply) =>
      reply.header("cache-control", "public, max-age=86400").type("image/svg+xml").send(await readFile("theme/assets/logo.svg")));

    scope.get(`${SHOP_PATH}/login`, async (_request, reply) => reply.redirect(SHOP_PATH, 303));
    scope.post(`${SHOP_PATH}/login`, async (request, reply) => {
      wrong = wrong.filter((at) => at > Date.now() - WRONG_FOR_MS);
      if (wrong.length >= MAX_WRONG) {
        return html(reply.code(429), loginPage("Too many wrong tries. Please wait 15 minutes."));
      }
      const given = (request.body as Record<string, string> | undefined)?.password?.trim() ?? "";
      if (!timingSafeEqual(sign(`password:${given}`), passwordMark)) {
        wrong.push(Date.now());
        return html(reply.code(401), loginPage("That password is not right. Please try again."));
      }
      const until = String(Date.now() + STAY_LOGGED_IN_S * 1_000);
      return setCookie(reply, `${until}.${sign(`until:${until}`).toString("hex")}`, STAY_LOGGED_IN_S).redirect(SHOP_PATH, 303);
    });
    scope.post(`${SHOP_PATH}/logout`, async (_request, reply) => setCookie(reply, "", 0).redirect(SHOP_PATH, 303));

    scope.get(`${SHOP_PATH}/photo/:code`, async (request, reply) => {
      const { code } = request.params as { code: string };
      const photo = /^BK-\d{3,}$/.test(code)
        ? await readFile(`listings/${code}/1-full-set.jpg`).catch(() => mainPhoto(pool, code))
        : undefined;
      if (!photo) return reply.code(404).send();
      return reply.header("cache-control", "private, max-age=604800").type("image/jpeg").send(photo);
    });

    if (newProducts) registerNewProductPages(scope, pool, newProducts);
    registerEditPages(scope, pool, { shopify, onChanged });

    // The colours of one design. Every colour keeps its own photos, price and stock.
    scope.get(`${SHOP_PATH}/colours/:code`, async (request, reply) => {
      const { saved } = request.query as { saved?: string };
      const body = await coloursPage(pool, (request.params as { code: string }).code, newProducts !== undefined, saved === "1");
      return body ? html(reply, body) : reply.redirect(SHOP_PATH, 303);
    });
    scope.post(`${SHOP_PATH}/colours/:code`, async (request, reply) => {
      const { code } = request.params as { code: string };
      const fields = (request.body ?? {}) as Record<string, string>;
      const colours = await coloursOf(pool, code);
      if (!colours.length) return reply.redirect(SHOP_PATH, 303);
      if (fields.leave) {
        if (colours.some((c) => c.code === fields.leave)) await leaveColours(pool, fields.leave);
      } else {
        for (const c of colours) {
          const colour = fields[`colour ${c.code}`]?.trim().replace(/\s+/g, " ").slice(0, 100);
          if (colour !== undefined) await pool.query("UPDATE products SET colour = $2 WHERE code = $1", [c.code, colour]);
        }
        if (fields.join && (await coloursOf(pool, fields.join)).length) await joinColours(pool, fields.join, code);
      }
      onChanged();
      return reply.redirect(`${SHOP_PATH}/colours/${encodeURIComponent(code)}?saved=1`, 303);
    });

    scope.get(SHOP_PATH, async (request, reply) => {
      const { done } = request.query as { done?: string };
      return html(reply, await homePage(pool, newProducts !== undefined, done, shopify));
    });

    // The question. Nothing is saved until the owner taps Yes.
    scope.get(`${SHOP_PATH}/change`, async (request, reply) => {
      const { sku = "", kind, pieces, metres: typed } = request.query as { sku?: string; kind?: string; pieces?: string; metres?: string };
      const size = await findSize(pool, sku);
      if (!size || !isKind(kind)) return reply.redirect(SHOP_PATH, 303);
      if (!isByLength(size.size)) return html(reply, changePage(size, kind, Number(pieces ?? 1)));
      const length = readLength(typed, kind === "shop_sale" ? "up" : "down");
      return html(reply, length && (kind === "stock_in" || length <= size.available)
        ? changePage(size, kind, length)
        : lengthPage(size, kind, typed));
    });
    scope.post(`${SHOP_PATH}/change`, async (request, reply) => {
      const { sku = "", kind, pieces, once = "" } = (request.body ?? {}) as Record<string, string>;
      const quantity = Number(pieces);
      const size = await findSize(pool, sku);
      if (!size || !isKind(kind) || !Number.isInteger(quantity) || quantity < 1 || quantity > 999 || !/^[0-9a-f-]{36}$/.test(once)) {
        return reply.redirect(SHOP_PATH, 303);
      }
      // `once` belongs to one question, so a second tap on Yes is not counted again.
      const result = await recordStock(pool, { source: kind, sku, quantity, reference: `page:${once}` });
      if (result.status === "insufficient") {
        return html(reply.code(409), messagePage(`I changed nothing. ${nameWithSize(size.name, size.size)} now has only ${amount(result.available, size.size)}.`));
      }
      if (result.status !== "applied" && result.status !== "duplicate") {
        return html(reply.code(409), messagePage("I changed nothing. Please go back and try again."));
      }
      onChanged();
      return reply.redirect(`${SHOP_PATH}?done=${result.movement.id}`, 303);
    });

    scope.get(`${SHOP_PATH}/undo/:id`, async (request, reply) => {
      const change = (await recentChanges(pool)).find((c) => c.id === (request.params as { id: string }).id);
      if (!change || change.undone) return html(reply, messagePage("That change was already taken back, or is too old."));
      return html(reply, page(`
        <h1>Take this back?</h1>
        <p class="big">${esc(sentence(change))}</p>
        <form method="post"><button class="yes">Yes, take it back</button></form>
        <a class="no" href="${SHOP_PATH}">No, keep it</a>`));
    });
    scope.post(`${SHOP_PATH}/undo/:id`, async (request, reply) => {
      const { id } = request.params as { id: string };
      const change = (await recentChanges(pool)).find((c) => c.id === id);
      if (!change) return reply.redirect(SHOP_PATH, 303);
      const result = await undoMovement(pool, id, `page-undo:${id}`);
      if (result.status !== "applied" && result.status !== "duplicate") {
        return html(reply.code(409), messagePage("I could not take that back, because it has been sold since."));
      }
      onChanged();
      return reply.redirect(`${SHOP_PATH}?done=${result.movement.id}`, 303);
    });

    scope.post(`${SHOP_PATH}/checked/:id`, async (request, reply) => {
      const { id } = request.params as { id: string };
      if (/^\d{1,15}$/.test(id)) await pool.query("UPDATE alerts SET resolved_at = now() WHERE id = $1 AND resolved_at IS NULL", [id]);
      return reply.redirect(SHOP_PATH, 303);
    });
  });
}

interface Size {
  sku: string;
  code: string;
  name: string;
  size: string;
  available: number;
}

/** Only sizes that Shopify has too, so a sale is never missed there while a product is being added. */
const SIZES = `SELECT v.sku, p.code, p.name, v.size, s.available
  FROM variants v JOIN products p ON p.id = v.product_id JOIN stock_levels s ON s.variant_id = v.id
  WHERE v.shopify_inventory_item_id IS NOT NULL`;

async function findSize(pool: pg.Pool, sku: string): Promise<Size | undefined> {
  return (await pool.query<Size>(`${SIZES} AND v.sku = $1`, [sku])).rows[0];
}

interface Change {
  id: string;
  source: Kind | "correction";
  name: string;
  size: string;
  change: number;
  previous: number;
  current: number;
  at: string;
  undone: boolean;
}

/** The last changes made by the owner. Online orders and the first count are not theirs to take back here. */
async function recentChanges(pool: pg.Pool): Promise<Change[]> {
  const { rows } = await pool.query<Change>(
    `SELECT m.id, m.source, p.name, v.size, m.change, m.previous_quantity AS previous, m.new_quantity AS current,
       to_char(m.created_at AT TIME ZONE 'Asia/Kolkata', 'FMDD Mon, FMHH12:MI AM') AS at,
       EXISTS (SELECT 1 FROM stock_movements u WHERE u.undoes_id = m.id) AS undone
     FROM stock_movements m JOIN variants v ON v.id = m.variant_id JOIN products p ON p.id = v.product_id
     WHERE m.source IN ('shop_sale', 'stock_in', 'correction') AND m.reference <> 'opening' ORDER BY m.id DESC LIMIT 10`,
  );
  return rows;
}

const sentence = (c: Change) => c.source === "correction"
  ? `Stock changed: ${amount(c.previous, c.size)} → ${amount(c.current, c.size)} of ${nameWithSize(c.name, c.size)}`
  : `${c.source === "shop_sale" ? "Shop sale" : "New stock"}: ${amount(Math.abs(c.change), c.size)} of ${nameWithSize(c.name, c.size)}`;

/** The page must open even when Shopify is slow or down, so then it is shown without prices. */
async function pricesFor(pool: pg.Pool, shopify?: Shopify): Promise<Map<string, ProductCheck>> {
  const checks = shopify
    ? await Promise.race([
        checkProducts(pool, shopify).catch((error: unknown) => {
          console.error("The prices could not be read:", error);
          return [];
        }),
        sleep(PRICE_WAIT_MS, [], { ref: false }),
      ])
    : [];
  return new Map(checks.map((c) => [c.code, c]));
}

function priceLine(check?: ProductCheck): string {
  if (!check) return "";
  const rupees = (n: number) => `₹${n.toLocaleString("en-IN")}`;
  const { price, fabric, warnings } = check;
  return (price === undefined ? "" : `<p>${rupees(price)}${fabric ? ` for 10 cm (${rupees(price * 10)} a metre)` : ""}</p>`)
    + warnings.map((w) => `<p class="alert">${warningText(w)}</p>`).join("");
}

async function homePage(pool: pg.Pool, canAdd: boolean, done?: string, shopify?: Shopify): Promise<string> {
  const [sizes, changes, alerts, unfinished, saved, prices] = await Promise.all([
    pool.query<Size>(`${SIZES} ORDER BY p.id, v.id`),
    recentChanges(pool),
    pool.query<{ id: string; message: string }>("SELECT id, message FROM alerts WHERE resolved_at IS NULL ORDER BY id LIMIT 20"),
    canAdd ? unfinishedProducts(pool) : [],
    done && /^\d{1,15}$/.test(done)
      ? pool.query<{ name: string; size: string; previous: number; current: number }>(
          `SELECT p.name, v.size, m.previous_quantity AS previous, m.new_quantity AS current
           FROM stock_movements m JOIN variants v ON v.id = m.variant_id JOIN products p ON p.id = v.product_id WHERE m.id = $1`,
          [done],
        )
      : undefined,
    pricesFor(pool, shopify),
  ]);
  const last = saved?.rows[0];
  const products = Map.groupBy(sizes.rows, (s) => s.code);
  return page(`
    ${last ? `<p class="done" role="status"><b>Saved.</b> ${esc(nameWithSize(last.name, last.size))}: ${isByLength(last.size) ? `${metres(last.previous)} → ${metres(last.current)}` : `${last.previous} → ${last.current}`}. The website changes too.</p>` : ""}
    ${alerts.rows.map((a) => `<form class="alert" method="post" action="${SHOP_PATH}/checked/${a.id}"><p><b>Please check:</b> ${esc(a.message)}</p><button>I have checked it</button></form>`).join("")}
    <h1>What did you sell?</h1>
    <p>Tap the size, or the metres for fabric. I will ask before I change anything.</p>
    ${[...products].map(([code, list]) => `
      <section>
        <img src="${SHOP_PATH}/photo/${esc(code)}" alt="" width="96" height="128" loading="lazy">
        <div>
          <h2>${esc(list[0]!.name)}</h2>
          <p class="code">${esc(code)}</p>
          ${priceLine(prices.get(code))}
          <div class="sizes">${list.map((s) => s.available
            ? `<a${isByLength(s.size) ? ' class="wide"' : ""} href="${SHOP_PATH}/change?kind=shop_sale&amp;sku=${encodeURIComponent(s.sku)}">${isByLength(s.size) ? `<b>${metres(s.available)}</b><span>left</span>` : `<b>${esc(s.size)}</b><span>${s.available} left</span>`}</a>`
            : `<a class="empty" href="${SHOP_PATH}/change?kind=stock_in&amp;sku=${encodeURIComponent(s.sku)}"><b>${isByLength(s.size) ? "0 m" : esc(s.size)}</b><span>none</span></a>`).join("")}</div>
          <details><summary>${list.some((s) => isByLength(s.size)) ? "Add more metres" : "New pieces arrived"}</summary><div class="sizes">${list.map((s) =>
            `<a class="add${isByLength(s.size) ? " wide" : ""}" href="${SHOP_PATH}/change?kind=stock_in&amp;sku=${encodeURIComponent(s.sku)}"><b>+ ${isByLength(s.size) ? "metres" : esc(s.size)}</b></a>`).join("")}</div></details>
          <a class="colours" href="${EDIT_PATH}/${encodeURIComponent(code)}">Change price or stock</a><br>
          <a class="colours" href="${SHOP_PATH}/colours/${encodeURIComponent(code)}">Colours of this design</a>
        </div>
      </section>`).join("") || "<p>There are no products yet.</p>"}
    ${canAdd ? `<h2 class="top">Add a product</h2>
      ${unfinished.length ? `<ul>${unfinished.map((p) => `<li><span>${esc(p.title || "Product without a name")}<small>${p.label}</small></span><a href="${SHOP_PATH}/new/${p.id}">Open</a></li>`).join("")}</ul>` : ""}
      <a class="no" href="${SHOP_PATH}/new">+ Add a new product</a>` : ""}
    ${changes.length ? `<h2 class="top">Your last changes</h2><ul>${changes.map((c) => `
      <li><span>${esc(sentence(c))}<small>${esc(c.at)}</small></span>${c.undone ? "<em>Taken back</em>" : `<a href="${SHOP_PATH}/undo/${c.id}">Undo</a>`}</li>`).join("")}</ul>` : ""}
    <form method="post" action="${SHOP_PATH}/logout"><button class="plain">Log out</button></form>`);
}

function changePage(size: Size, kind: Kind, asked: number): string {
  const sale = kind === "shop_sale";
  const most = sale ? size.available : 999;
  if (!most) return messagePage(`${nameWithSize(size.name, size.size)} has none left.`);
  const pieces = Number.isInteger(asked) ? Math.min(Math.max(asked, 1), most) : 1;
  const fabric = isByLength(size.size);
  const count = (n: number) => amount(n, size.size);
  const after = size.available + (sale ? -pieces : pieces);
  const step = (to: number, sign: string, label: string) => to < 1 || to > most
    ? `<span class="step off" aria-hidden="true">${sign}</span>`
    : `<a class="step" aria-label="${label}" href="${SHOP_PATH}/change?kind=${kind}&amp;sku=${encodeURIComponent(size.sku)}&amp;${isByLength(size.size) ? `metres=${to / 10}` : `pieces=${to}`}">${sign}</a>`;
  return page(`
    <h1>${sale ? "Sold in the shop?" : fabric ? "More metres arrived?" : "New pieces arrived?"}</h1>
    <section><img src="${SHOP_PATH}/photo/${esc(size.code)}" alt="" width="96" height="128">
      <div><h2>${esc(size.name)}</h2>${fabric ? "" : `<p class="big">Size ${esc(size.size)}</p>`}</div></section>
    <div class="count">${step(pieces - 1, "−", fabric ? "10 cm less" : "One less")}<strong>${count(pieces)}</strong>${step(pieces + 1, "+", fabric ? "10 cm more" : "One more")}</div>
    <p class="big">${fabric ? `Metres for online sale: ${metres(size.available)} → ${metres(after)}` : `Pieces for online sale: ${size.available} → ${after}`}</p>
    <form method="post" action="${SHOP_PATH}/change">
      <input type="hidden" name="sku" value="${esc(size.sku)}"><input type="hidden" name="kind" value="${kind}">
      <input type="hidden" name="pieces" value="${pieces}"><input type="hidden" name="once" value="${randomUUID()}">
      <button class="yes">Yes, ${count(pieces)} ${sale ? "sold" : "arrived"}</button>
    </form>
    <a class="no" href="${SHOP_PATH}">No, go back</a>`);
}

async function coloursPage(pool: pg.Pool, code: string, canAdd: boolean, saved: boolean): Promise<string | undefined> {
  const colours = await coloursOf(pool, code);
  if (!colours.length) return undefined;
  const { rows: others } = await pool.query<{ code: string; name: string }>(
    "SELECT code, name FROM products WHERE code <> ALL($1) ORDER BY id DESC", [colours.map((c) => c.code)]);
  const at = `${SHOP_PATH}/colours/${encodeURIComponent(code)}`;
  const several = colours.length > 1;
  return page(`
    <h1>Colours of this design</h1>
    ${saved ? '<p class="done" role="status"><b>Saved.</b> The website changes in about a minute.</p>' : ""}
    <p>${several ? "Customers see these together and can tap from one colour to another." : "This design has one colour now."}</p>
    ${canAdd ? `<a class="yes" href="${SHOP_PATH}/new?same_as=${encodeURIComponent(code)}">+ Add another colour</a>` : ""}
    <form method="post" action="${at}">
      ${colours.map((c) => `<section><img src="${SHOP_PATH}/photo/${esc(c.code)}" alt="" width="96" height="128" loading="lazy">
        <div><h2>${esc(c.name)}</h2><p class="code">${esc(c.code)}</p>
        <label>Colour name<input name="colour ${esc(c.code)}" value="${esc(c.colour)}" maxlength="100"></label>
        <a class="colours" href="${EDIT_PATH}/${encodeURIComponent(c.code)}">Change price or stock</a></div></section>`).join("")}
      ${others.length ? `<label>Did you already add another colour?<span class="hint"><br>Choose it here to show it together with this one.</span>
        <select name="join"><option value="">No</option>${others.map((o) => `<option value="${esc(o.code)}">${esc(o.code)}: ${esc(o.name)}</option>`).join("")}</select></label>` : ""}
      <button class="no" style="margin-top:16px">Save</button>
    </form>
    ${several ? `<details><summary>Show one of these separately</summary>${colours.map((c) =>
      `<form method="post" action="${at}"><input type="hidden" name="leave" value="${esc(c.code)}"><button class="plain">Take out ${esc(c.colour || c.name)} (${esc(c.code)})</button></form>`).join("")}</details>` : ""}
    <a class="no" style="margin-top:12px" href="${SHOP_PATH}">Go back</a>`);
}

/** Asks for a length. The next page asks for the Yes. `typed` is an answer that could not be used. */
function lengthPage(size: Size, kind: Kind, typed?: string): string {
  const sale = kind === "shop_sale";
  if (sale && !size.available) return messagePage(`${size.name} has none left.`);
  const problem = typed === undefined ? "" : sale && readLength(typed, "up")
    ? `Only ${metres(size.available)} is left.`
    : "Please write the metres as a number, for example 1.6";
  return page(`
    <h1>${sale ? "How many metres did you sell?" : "How many metres do you want to add?"}</h1>
    <section><img src="${SHOP_PATH}/photo/${esc(size.code)}" alt="" width="96" height="128">
      <div><h2>${esc(size.name)}</h2><p class="big">${metres(size.available)} left</p></div></section>
    ${problem ? `<p class="alert" role="alert">${esc(problem)}</p>` : ""}
    <form action="${SHOP_PATH}/change">
      <input type="hidden" name="kind" value="${kind}"><input type="hidden" name="sku" value="${esc(size.sku)}">
      <label>Metres<span class="hint"><br>${sale
        ? "For example 1.6. I count in steps of 10 cm, so 1.25 is counted as 1.3."
        : "Only for this same roll. Add a new roll as a new product, so every customer gets one uncut piece."}</span>
        <input name="metres" inputmode="decimal" maxlength="10" required autofocus value="${esc(typed ?? "")}"></label>
      <button class="yes">Next</button>
    </form>
    <a class="no" href="${SHOP_PATH}">Go back</a>`);
}

const loginPage = (problem?: string) => page(`
  <h1>Shop page</h1>
  ${problem ? `<p class="alert" role="alert">${esc(problem)}</p>` : ""}
  <form method="post" action="${SHOP_PATH}/login">
    <input type="text" name="username" value="Boonkaar shop" autocomplete="username" hidden>
    <label>Password<input type="password" name="password" autocomplete="current-password" required></label>
    <button class="yes">Open</button>
  </form>`);
