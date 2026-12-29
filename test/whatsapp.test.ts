import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import type pg from "pg";
import { buildApp } from "../src/app.js";
import { recordStock } from "../src/stock.js";
import type { Shopify } from "../src/shopify.js";
import { WhatsApp, whatsAppSettings } from "../src/whatsapp.js";
import { runDueJobs } from "../src/worker.js";
import { freshDatabase } from "./database.js";

const settings = { token: "t", phoneNumberId: "555", appSecret: "s", verifyToken: "word", ownerNumber: "915550100199" };
let pool: pg.Pool;
let app: ReturnType<typeof buildApp>;
let sent: { text: string; buttons: string[] }[];
let pushes: number[];
let failWith: { status: number; code: number } | undefined;
const shopify = { adjustStock: async (_item: string, change: number) => void pushes.push(change) } as unknown as Shopify;
const whatsApp = new WhatsApp(settings, (async (url: string, init: RequestInit) => {
  assert.match(url, /\/555\/messages$/);
  if (failWith) {
    const { status, code } = failWith;
    failWith = undefined;
    return new Response(JSON.stringify({ error: { code, message: "no" } }), { status });
  }
  const body = JSON.parse(init.body as string);
  assert.equal(body.to, settings.ownerNumber);
  const buttons = body.interactive?.action.buttons.map((b: any) => b.reply) ?? [];
  assert.ok(buttons.every((b: any) => b.title.length <= 20));
  sent.push({ text: body.text?.body ?? body.interactive.body.text, buttons: buttons.map((b: any) => b.id) });
  return new Response("{}");
}) as unknown as typeof fetch);

before(async () => {
  pool = await freshDatabase();
  app = buildApp(pool, { whatsApp: { settings, onSaved: () => {} } });
});
after(() => pool.end());
beforeEach(async () => {
  await pool.query(`TRUNCATE products, variants, stock_levels, stock_movements, shopify_pushes, alerts,
    whatsapp_messages, stock_requests RESTART IDENTITY CASCADE`);
  await pool.query("INSERT INTO products (code, name) VALUES ('BK-002', 'Blue Kurti Set'), ('BK-003', 'Pink Kurti Set')");
  await pool.query(`INSERT INTO variants (product_id, sku, size, shopify_inventory_item_id)
    SELECT p.id, p.code || '-' || s, s, p.code || s FROM products p, unnest(ARRAY['40', '42']) s ORDER BY p.id, s`);
  await pool.query("INSERT INTO stock_levels (variant_id) SELECT id FROM variants");
  for (const sku of ["BK-002-40", "BK-002-42"]) await recordStock(pool, { source: "stock_in", sku, quantity: 2, reference: "opening" });
  await pool.query("UPDATE shopify_pushes SET done_at = now()");
  [sent, pushes, failWith] = [[], [], undefined];
});

let next = 0;
function post(message: object, change: { from?: string; secret?: string; phone?: string; id?: string } = {}) {
  const payload = JSON.stringify({ entry: [{ changes: [{ field: "messages", value: {
    metadata: { phone_number_id: change.phone ?? "555" },
    messages: [{ id: change.id ?? `wamid.${++next}`, from: change.from ?? settings.ownerNumber, ...message }],
  } }] }] });
  const signature = createHmac("sha256", change.secret ?? "s").update(payload).digest("hex");
  return app.inject({ method: "POST", url: "/webhooks/whatsapp", payload,
    headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${signature}` } });
}
const text = (body: string) => ({ type: "text", text: { body } });
const tap = (id: string) => ({ type: "interactive", interactive: { button_reply: { id } } });
const work = () => runDueJobs(pool, shopify, whatsApp);
async function say(message: object) {
  assert.equal((await post(message)).statusCode, 200);
  await work();
  return sent.at(-1)!;
}
const count = async (sku = "BK-002-42") =>
  (await pool.query("SELECT available FROM stock_levels JOIN variants ON id = variant_id WHERE sku = $1", [sku])).rows[0].available;

test("Meta can connect only with the right word", async () => {
  const get = (word: string) => app.inject(`/webhooks/whatsapp?hub.mode=subscribe&hub.challenge=123&hub.verify_token=${word}`);
  assert.equal((await get("word")).body, "123");
  assert.equal((await get("wrong")).statusCode, 403);
});

test("a shop sale changes one size, only after Yes, and lowers the website count once", async () => {
  const question = await say(text("sold blue 42"));
  assert.match(question.text, /1 piece of Blue Kurti Set \(BK-002\), size 42.*from 2 to 1/);
  assert.equal(await count(), 2);
  assert.match((await say(tap(question.buttons[0]!))).text, /Done.*2 → 1/);
  assert.deepEqual([await count(), await count("BK-002-40"), pushes], [1, 2, [-1]]);
  await say(tap(question.buttons[0]!));
  assert.match((await say(tap(question.buttons[1]!))).text, /already done/);
  assert.deepEqual([await count(), pushes], [1, [-1]]);
});

test("No changes nothing, and a later Yes on the same question does not either", async () => {
  const question = await say(text("sold blue 42"));
  assert.match((await say(text("no"))).text, /changed nothing/);
  assert.match((await say(tap(question.buttons[0]!))).text, /already said No/);
  assert.equal(await count(), 2);
});

test("undo takes back the last WhatsApp change once", async () => {
  await say(text("sold 2 blue 42"));
  await say(text("yes"));
  assert.equal(await count(), 0);
  const question = await say(text("undo"));
  assert.match(question.text, /Take back the shop sale of 2 pieces/);
  await say(tap(question.buttons[0]!));
  await say(tap(question.buttons[0]!));
  assert.deepEqual([await count(), pushes], [2, [-2, 2]]);
  assert.match((await say(text("undo"))).text, /no change from WhatsApp/);
});

test("the shelf cannot go below zero, even if an online order came in before Yes", async () => {
  assert.match((await say(text("sold 3 blue 42"))).text, /only 2 pieces/);
  const question = await say(text("sold 2 blue 42"));
  await recordStock(pool, { source: "online_sale", sku: "BK-002-42", quantity: 1, reference: "line:1" });
  assert.match((await say(tap(question.buttons[0]!))).text, /changed nothing.*only 1 piece left/);
  assert.equal(await count(), 1);
});

test("other numbers, false signatures and other business numbers are ignored", async () => {
  assert.equal((await post(text("sold blue 42"), { from: "915550100111" })).statusCode, 200);
  assert.equal((await post(text("sold blue 42"), { phone: "777" })).statusCode, 200);
  assert.equal((await post(text("sold blue 42"), { secret: "wrong" })).statusCode, 401);
  await work();
  assert.equal(sent.length, 0);
  assert.equal((await pool.query("SELECT 1 FROM whatsapp_messages")).rowCount, 0);
});

test("a message sent twice by Meta, or answered after a failure, asks one question", async () => {
  failWith = { status: 500, code: 1 };
  await post(text("sold blue 42"), { id: "same" });
  await post(text("sold blue 42"), { id: "same" });
  await work();
  assert.equal(sent.length, 0);
  await pool.query("UPDATE whatsapp_messages SET next_attempt_at = now()");
  await work();
  assert.equal(sent.length, 1);
  assert.equal((await pool.query("SELECT 1 FROM stock_requests")).rowCount, 1);
});

test("an answer that is a day late changes nothing, and a closed chat is not retried", async () => {
  const question = await say(text("sold blue 42"));
  await pool.query("UPDATE stock_requests SET asked_at = now() - interval '2 days'");
  assert.match((await say(tap(question.buttons[0]!))).text, /more than a day old/);
  assert.equal(await count(), 2);
  failWith = { status: 400, code: 131047 };
  await post(text("stock"));
  await work();
  assert.equal((await pool.query("SELECT 1 FROM whatsapp_messages WHERE done_at IS NULL")).rowCount, 0);
});

test("stock lists and problems reach the owner", async () => {
  assert.match((await say(text("stock blue"))).text, /\*BK-002\* Blue Kurti Set\n40: 2\n42: 2$/);
  assert.match((await say(text("low stock"))).text, /BK-003/);
  await pool.query("INSERT INTO alerts (reference, message) VALUES ('a', 'Count the shelf.')");
  await work();
  await work();
  assert.deepEqual(sent.slice(2).map((s) => s.text), ["Please check: Count the shelf."]);
});

test("the keys are used only when all are there, and a 10-digit number gets India's code", () => {
  const env = { WHATSAPP_TOKEN: "t", WHATSAPP_PHONE_NUMBER_ID: "5", WHATSAPP_APP_SECRET: "s", WHATSAPP_VERIFY_TOKEN: "w", OWNER_WHATSAPP_NUMBER: "55501 00199" };
  assert.equal(whatsAppSettings(env)?.ownerNumber, "915550100199");
  assert.equal(whatsAppSettings({ ...env, WHATSAPP_APP_SECRET: "" }), undefined);
});
