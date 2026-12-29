import { createHmac, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { recordStock, undoMovement } from "./stock.js";

export const SHOP_PATH = "/shop";
const COOKIE = "boonkaar_shop";
const STAY_LOGGED_IN_S = 30 * 24 * 60 * 60;
const MIN_PASSWORD = 10;
/** Wrong passwords allowed in the time below, from everyone together. People already logged in are not affected. */
const MAX_WRONG = 10;
const WRONG_FOR_MS = 15 * 60_000;

export interface ShopPageOptions {
  password: string;
  /** Called after a change is saved, so the website count follows at once. */
  onChanged: () => void;
}

/** Returns nothing until a long enough password has been added. */
export function shopPassword(env = process.env): string | undefined {
  const password = env.SHOP_PAGE_PASSWORD?.trim();
  return password && password.length >= MIN_PASSWORD ? password : undefined;
}

type Kind = "shop_sale" | "stock_in";
const isKind = (value: unknown): value is Kind => value === "shop_sale" || value === "stock_in";

/** The owner's private page for recording shop sales and new stock from a phone. */
export function registerShopPage(app: FastifyInstance, pool: pg.Pool, { password, onChanged }: ShopPageOptions): void {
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
          "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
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
        ? await readFile(`listings/${code}/1-full-set.jpg`).catch(() => undefined)
        : undefined;
      if (!photo) return reply.code(404).send();
      return reply.header("cache-control", "private, max-age=604800").type("image/jpeg").send(photo);
    });

    scope.get(SHOP_PATH, async (request, reply) => {
      const { done } = request.query as { done?: string };
      return html(reply, await homePage(pool, done));
    });

    // The question. Nothing is saved until the owner taps Yes.
    scope.get(`${SHOP_PATH}/change`, async (request, reply) => {
      const { sku = "", kind, pieces } = request.query as { sku?: string; kind?: string; pieces?: string };
      const size = await findSize(pool, sku);
      if (!size || !isKind(kind)) return reply.redirect(SHOP_PATH, 303);
      return html(reply, changePage(size, kind, Number(pieces ?? 1)));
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
        return html(reply.code(409), messagePage(`I changed nothing. ${size.name}, size ${size.size}, now has only ${count(result.available)}.`));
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
        return html(reply.code(409), messagePage("I could not take that back, because those pieces have been sold since."));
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

const SIZES = `SELECT v.sku, p.code, p.name, v.size, s.available
  FROM variants v JOIN products p ON p.id = v.product_id JOIN stock_levels s ON s.variant_id = v.id`;

async function findSize(pool: pg.Pool, sku: string): Promise<Size | undefined> {
  return (await pool.query<Size>(`${SIZES} WHERE v.sku = $1`, [sku])).rows[0];
}

interface Change {
  id: string;
  source: Kind;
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
     WHERE m.source IN ('shop_sale', 'stock_in') AND m.reference <> 'opening' ORDER BY m.id DESC LIMIT 10`,
  );
  return rows;
}

const count = (pieces: number) => (pieces === 1 ? "1 piece" : `${pieces} pieces`);
const sentence = (c: Change) =>
  `${c.source === "shop_sale" ? "Shop sale" : "New stock"}: ${count(Math.abs(c.change))} of ${c.name}, size ${c.size}`;

async function homePage(pool: pg.Pool, done?: string): Promise<string> {
  const [sizes, changes, alerts, saved] = await Promise.all([
    pool.query<Size>(`${SIZES} ORDER BY p.id, v.id`),
    recentChanges(pool),
    pool.query<{ id: string; message: string }>("SELECT id, message FROM alerts WHERE resolved_at IS NULL ORDER BY id LIMIT 20"),
    done && /^\d{1,15}$/.test(done)
      ? pool.query<{ name: string; size: string; previous: number; current: number }>(
          `SELECT p.name, v.size, m.previous_quantity AS previous, m.new_quantity AS current
           FROM stock_movements m JOIN variants v ON v.id = m.variant_id JOIN products p ON p.id = v.product_id WHERE m.id = $1`,
          [done],
        )
      : undefined,
  ]);
  const last = saved?.rows[0];
  const products = Map.groupBy(sizes.rows, (s) => s.code);
  return page(`
    ${last ? `<p class="done" role="status"><b>Saved.</b> ${esc(last.name)}, size ${esc(last.size)}: ${last.previous} → ${last.current}. The website changes too.</p>` : ""}
    ${alerts.rows.map((a) => `<form class="alert" method="post" action="${SHOP_PATH}/checked/${a.id}"><p><b>Please check:</b> ${esc(a.message)}</p><button>I have checked it</button></form>`).join("")}
    <h1>What did you sell?</h1>
    <p>Tap the size. I will ask before I change anything.</p>
    ${[...products].map(([code, list]) => `
      <section>
        <img src="${SHOP_PATH}/photo/${esc(code)}" alt="" width="96" height="128" loading="lazy">
        <div>
          <h2>${esc(list[0]!.name)}</h2>
          <p class="code">${esc(code)}</p>
          <div class="sizes">${list.map((s) => s.available
            ? `<a href="${SHOP_PATH}/change?kind=shop_sale&amp;sku=${encodeURIComponent(s.sku)}"><b>${esc(s.size)}</b><span>${s.available} left</span></a>`
            : `<a class="empty" href="${SHOP_PATH}/change?kind=stock_in&amp;sku=${encodeURIComponent(s.sku)}"><b>${esc(s.size)}</b><span>none</span></a>`).join("")}</div>
          <details><summary>New pieces arrived</summary><div class="sizes">${list.map((s) =>
            `<a class="add" href="${SHOP_PATH}/change?kind=stock_in&amp;sku=${encodeURIComponent(s.sku)}"><b>+ ${esc(s.size)}</b></a>`).join("")}</div></details>
        </div>
      </section>`).join("") || "<p>There are no products yet.</p>"}
    ${changes.length ? `<h2 class="top">Your last changes</h2><ul>${changes.map((c) => `
      <li><span>${esc(sentence(c))}<small>${esc(c.at)}</small></span>${c.undone ? "<em>Taken back</em>" : `<a href="${SHOP_PATH}/undo/${c.id}">Undo</a>`}</li>`).join("")}</ul>` : ""}
    <form method="post" action="${SHOP_PATH}/logout"><button class="plain">Log out</button></form>`);
}

function changePage(size: Size, kind: Kind, asked: number): string {
  const sale = kind === "shop_sale";
  const most = sale ? size.available : 999;
  if (!most) return messagePage(`${size.name}, size ${size.size}, has none left.`);
  const pieces = Number.isInteger(asked) ? Math.min(Math.max(asked, 1), most) : 1;
  const after = size.available + (sale ? -pieces : pieces);
  const step = (to: number, sign: string, label: string) => to < 1 || to > most
    ? `<span class="step off" aria-hidden="true">${sign}</span>`
    : `<a class="step" aria-label="${label}" href="${SHOP_PATH}/change?kind=${kind}&amp;sku=${encodeURIComponent(size.sku)}&amp;pieces=${to}">${sign}</a>`;
  return page(`
    <h1>${sale ? "Sold in the shop?" : "New pieces arrived?"}</h1>
    <section><img src="${SHOP_PATH}/photo/${esc(size.code)}" alt="" width="96" height="128">
      <div><h2>${esc(size.name)}</h2><p class="big">Size ${esc(size.size)}</p></div></section>
    <div class="count">${step(pieces - 1, "−", "One less")}<strong>${count(pieces)}</strong>${step(pieces + 1, "+", "One more")}</div>
    <p class="big">Pieces for online sale: ${size.available} → ${after}</p>
    <form method="post" action="${SHOP_PATH}/change">
      <input type="hidden" name="sku" value="${esc(size.sku)}"><input type="hidden" name="kind" value="${kind}">
      <input type="hidden" name="pieces" value="${pieces}"><input type="hidden" name="once" value="${randomUUID()}">
      <button class="yes">Yes, ${count(pieces)} ${sale ? "sold" : "arrived"}</button>
    </form>
    <a class="no" href="${SHOP_PATH}">No, go back</a>`);
}

const messagePage = (text: string) => page(`<p class="big">${esc(text)}</p><a class="yes" href="${SHOP_PATH}">Go back</a>`);

const loginPage = (problem?: string) => page(`
  <h1>Shop page</h1>
  ${problem ? `<p class="alert" role="alert">${esc(problem)}</p>` : ""}
  <form method="post" action="${SHOP_PATH}/login">
    <input type="text" name="username" value="Boonkaar shop" autocomplete="username" hidden>
    <label>Password<input type="password" name="password" autocomplete="current-password" required></label>
    <button class="yes">Open</button>
  </form>`);

const html = (reply: FastifyReply, body: string) => reply.type("text/html; charset=utf-8").send(body);

const esc = (text: string) =>
  text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const page = (content: string) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#a80f1e">
<title>Boonkaar shop page</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#fff;color:#17110f;font:17px/1.5 system-ui,sans-serif}
header{border-bottom:4px solid #a80f1e;padding:14px 16px}
header img{display:block;width:180px;height:auto}
main{max-width:560px;margin:0 auto;padding:20px 16px 48px}
h1{font-size:28px;line-height:1.2;margin:8px 0}h2{font-size:17px;line-height:1.3;margin:0}.top{font-size:20px;margin-top:32px}
p{margin:0 0 12px}.big{font-size:20px}.code,small{color:#6b5d57;font-size:14px}small{display:block}
section{display:flex;gap:14px;padding:18px 0;border-bottom:1px solid #e6dcd8}section>div{flex:1;min-width:0}
section img{width:96px;height:128px;object-fit:cover;object-position:top;flex:none;background:#ffe9ee}
.sizes{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px}
.sizes a{display:block;text-align:center;padding:8px 2px;border:2px solid #a80f1e;color:#a80f1e;text-decoration:none;min-height:48px}
.sizes b{display:block;font-size:20px;line-height:1.2}.sizes span{font-size:13px}
.sizes .empty{border-color:#b9aca6;color:#6b5d57}.sizes .add{border-color:#2b1029;color:#2b1029}
summary{padding:12px 0;color:#2b1029;text-decoration:underline;cursor:pointer}
button,.yes,.no{display:block;width:100%;min-height:54px;padding:13px;text-align:center;font:600 18px/1.4 system-ui,sans-serif;border:2px solid #a80f1e;background:#fff;color:#a80f1e;cursor:pointer;text-decoration:none;border-radius:0}
.yes{background:#a80f1e;color:#fff;margin:16px 0 12px}.no{border-color:#2b1029;color:#2b1029}
.plain{border:0;color:#6b5d57;font-weight:400;text-decoration:underline;margin-top:32px}
.count{display:flex;align-items:center;justify-content:space-between;margin:20px 0;font-size:26px}
.step{width:60px;height:60px;display:grid;place-items:center;border:2px solid #2b1029;color:#2b1029;text-decoration:none;font-size:30px}.off{opacity:.25}
.done{background:#e8f5e9;border-left:5px solid #1b6e33;padding:12px}.alert{background:#fff4e0;border-left:5px solid #b25b00;padding:12px;margin-bottom:12px}
ul{list-style:none;margin:8px 0;padding:0}li{display:flex;justify-content:space-between;gap:12px;align-items:center;padding:10px 0;border-bottom:1px solid #e6dcd8}
li a{padding:12px 8px;color:#a80f1e;font-weight:600}li em{color:#6b5d57}
label{display:block;font-weight:600}input{display:block;width:100%;height:52px;margin-top:6px;padding:0 12px;font-size:18px;border:2px solid #2b1029;border-radius:0}
[hidden]{display:none}
a:focus-visible,button:focus-visible,summary:focus-visible,input:focus-visible{outline:3px solid #d8486a;outline-offset:2px}
</style>
</head>
<body><header><img src="${SHOP_PATH}/logo.svg" alt="Boonkaar" width="180" height="23"></header><main>${content}</main></body>
</html>`;
