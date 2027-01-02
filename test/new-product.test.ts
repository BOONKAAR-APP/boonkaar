import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, beforeEach, test } from "node:test";
import type pg from "pg";
import sharp from "sharp";
import { buildApp } from "../src/app.js";
import { colourGroups, sendColours } from "../src/colours.js";
import { startAdding } from "../src/new-product.js";
import { freshDatabase } from "./database.js";
import { fakeShopify } from "./fake-shopify.js";

const PASSWORD = "three red lotus";
let pool: pg.Pool;
let store: ReturnType<typeof fakeShopify>;
let adding: ReturnType<typeof startAdding>;
let app: ReturnType<typeof buildApp>;
let cookie: string;
let photo: Buffer;
const errors: unknown[] = [];

before(async () => {
  pool = await freshDatabase();
  // Lying on its side, as phones save them, with the place it was taken hidden inside.
  photo = await sharp({ create: { width: 3000, height: 2000, channels: 3, background: "#a80f1e" } })
    .withExif({ IFD0: { Artist: "secret place" } }).withMetadata({ orientation: 6 }).jpeg().toBuffer();
});
after(() => pool.end());
beforeEach(async () => {
  await pool.query("TRUNCATE products, variants, stock_levels, stock_movements, shopify_pushes, alerts, new_products, new_product_photos RESTART IDENTITY CASCADE");
  await pool.query("INSERT INTO products (code, name) VALUES ('BK-003', 'Pink')");
  errors.length = 0;
  store = fakeShopify();
  adding = startAdding(pool, store.shopify, { error: (error) => void errors.push(error) }, new Map(), async () => {});
  app = buildApp(pool, { shopPage: { password: PASSWORD, onChanged: () => {}, newProducts: adding } });
  cookie = String((await post("/shop/login", { password: PASSWORD }, "")).headers["set-cookie"]).split(";")[0]!;
});

const post = (url: string, fields: Record<string, string> = {}, as = cookie) => app.inject({
  method: "POST", url, payload: new URLSearchParams(fields).toString(),
  headers: { "content-type": "application/x-www-form-urlencoded", cookie: as },
});
const get = (url: string, as = cookie) => app.inject({ url, headers: { cookie: as } });
const kurti = {
  category: "kurti", title: "Green <Sambalpuri> Kurti Set", price: "1600", included: "Kurti, pants and dupatta",
  fabric: "Cotton", colour: "Green", details: "Soft & light.\nWash by hand.", "pieces 40": "3", "pieces 42": "", "pieces XL": "1",
};
async function send(id: string, fields: Record<string, string>, photos: [string, Buffer][] = [], as = cookie) {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.append(name, value);
  for (const [name, data] of photos) form.append(name, new Blob([new Uint8Array(data)], { type: "image/jpeg" }), data.length ? "p.jpg" : "");
  const request = new Request("http://x/", { method: "POST", body: form });
  return app.inject({
    method: "POST", url: `/shop/new/${id}`, payload: Buffer.from(await request.arrayBuffer()),
    headers: { "content-type": request.headers.get("content-type")!, cookie: as },
  });
}
const row = async (id: string) => (await pool.query("SELECT * FROM new_products WHERE id = $1", [id])).rows[0];
const versionOf = (body: string) => body.match(/name="version" value="(\d+)"/)?.[1] ?? "";
const stock = async () => (await pool.query("SELECT sku, available FROM variants JOIN stock_levels ON variant_id = id ORDER BY id")).rows.map((r) => `${r.sku}:${r.available}`);

test("a product reaches the website only after the owner says yes to its preview", async () => {
  const id = randomUUID();
  assert.match((await get("/shop/new?category=kurti")).body, /name="pieces 40"/);
  assert.match((await get("/shop/new?category=kurti")).body, /value="1 kurti"/);
  assert.doesNotMatch((await get("/shop/new")).body, /saree/i);
  await send(id, kurti, [["main", photo], ["more", photo], ["more", photo]]);
  const preview = (await get(`/shop/new/${id}`)).body;
  assert.match(preview, /Green &lt;Sambalpuri&gt; Kurti Set/);
  assert.match(preview, /₹1,600/);
  assert.match(preview, /40: 3<br>XL: 1/);
  adding.wake();
  await adding.idle();
  assert.equal(store.state.saves, 0);
  assert.deepEqual(await stock(), []);

  const fields = { version: versionOf(preview), show: "yes" };
  await Promise.all([post(`/shop/new/${id}/approve`, fields), post(`/shop/new/${id}/approve`, fields)]);
  await adding.idle();
  assert.deepEqual(errors, []);
  assert.equal((await row(id)).state, "on_website");
  assert.equal(store.state.saves, 1);
  assert.deepEqual(await stock(), ["BK-004-40:3", "BK-004-XL:1"]);
  const [[handle, saved]] = [...store.state.products] as [[string, any]];
  assert.equal(handle, "green-sambalpuri-kurti-set-bk-004");
  assert.equal(saved.status, "ACTIVE");
  assert.deepEqual(saved.tags, ["Sambalpuri", "Kurti Set"]);
  assert.equal(saved.files.length, 3);
  assert.equal(saved.descriptionHtml, "<p>Soft &amp; light.</p><p>Wash by hand.</p><ul><li><strong>You get:</strong> Kurti, pants and dupatta</li><li><strong>Fabric:</strong> Cotton</li><li><strong>Colour:</strong> Green</li></ul>");
  assert.match((await get(`/shop/new/${id}`)).body, /It’s on your website/);
  // It can be sold on the shop page straight away.
  assert.match((await get("/shop")).body, /sku=BK-004-40/);
  assert.equal((await get("/shop/photo/BK-004")).headers["content-type"], "image/jpeg");
});

test("photos are turned upright, made smaller and lose their hidden data", async () => {
  const id = randomUUID();
  await send(id, kurti, [["main", photo]]);
  const saved = (await get(`/shop/new/${id}/photo/1`)).rawPayload;
  const about = await sharp(saved).metadata();
  assert.deepEqual([about.width, about.height, about.exif, about.orientation], [1365, 2048, undefined, undefined]);
  assert.ok(!saved.includes("secret place"));
});

test("a saree is one size with the plain code, and can stay hidden until later", async () => {
  const id = randomUUID();
  await send(id, { category: "saree", title: "Red Sambalpuri Saree", price: "2500", included: "Saree", "pieces Free size": "2" }, [["main", photo], ["more", Buffer.alloc(0)]]);
  await post(`/shop/new/${id}/approve`, { version: versionOf((await get(`/shop/new/${id}`)).body), show: "no" });
  await adding.idle();
  assert.equal((await row(id)).state, "hidden");
  assert.deepEqual(await stock(), ["BK-004:2"]);
  assert.equal([...store.state.products.values()][0].status, "DRAFT");
  assert.deepEqual(store.state.channels, []);
  assert.match((await get("/shop")).body, /Hidden from customers/);
  await post(`/shop/new/${id}/approve`, { show: "yes" });
  await adding.idle();
  assert.equal((await row(id)).state, "on_website");
  assert.deepEqual([store.state.saves, await stock()], [1, ["BK-004:2"]]);
});

const fabric = {
  category: "fabric", title: "Maroon Sambalpuri Cotton Fabric", metre_price: "255", metres: "12.47", grams: "145",
  included: "Fabric in one piece, cut to the length you choose", fabric: "Cotton, 44 inches wide",
};

test("fabric is counted in 10 cm pieces, never more than the roll, and carries its weight", async () => {
  const id = randomUUID();
  assert.match((await get("/shop/new?category=fabric")).body, /name="metres"/);
  await send(id, fabric, [["main", photo]]);
  const preview = (await get(`/shop/new/${id}`)).body;
  assert.match(preview, /₹255 a metre<small>1\.6 m will cost ₹408</);
  assert.match(preview, /12\.4 m/);
  assert.match((await get(`/shop/new/${id}/edit`)).body, /name="metres" value="12.4"/);
  await post(`/shop/new/${id}/approve`, { version: versionOf(preview), show: "yes" });
  await adding.idle();
  assert.deepEqual([(await row(id)).state, await stock(), errors], ["on_website", ["BK-004:124"], []]);
  const saved: any = [...store.state.products.values()][0];
  assert.deepEqual(saved.tags, ["Sambalpuri", "Sambalpuri Fabric"]);
  const [variant] = saved.variants;
  assert.deepEqual([variant.optionValues[0].name, variant.price, variant.inventoryItem],
    ["10 cm", "25.5", { tracked: true, measurement: { weight: { value: 14.5, unit: "GRAMS" } } }]);
  assert.match((await get("/shop")).body, /<b>12\.4 m<\/b><span>left/);
});

test("fabric typed in before prices were for 1 metre keeps its real price", async () => {
  const id = randomUUID();
  await send(id, { ...fabric, metre_price: "25" }, [["main", photo]]);
  await send(randomUUID(), { ...kurti }, [["main", photo]]);
  await pool.query(await readFile("migrations/010_metre_price.sql", "utf8"));
  assert.deepEqual((await pool.query("SELECT price FROM new_products ORDER BY price")).rows.map((r) => r.price), [250, 1600]);
  const body = (await get(`/shop/new/${id}`)).body;
  assert.match(body, /₹250 a metre/);
  await post(`/shop/new/${id}/approve`, { version: versionOf(body), show: "yes" });
  await adding.idle();
  assert.equal(([...store.state.products.values()][0] as any).variants[0].price, "25");
});

test("fabric needs a usable length, and may wait for its weight", async () => {
  const id = randomUUID();
  for (const metres of ["", "0", "0.05", "1250", "abc"]) {
    await send(id, { ...fabric, metres, grams: "" }, [["main", photo]]);
    assert.match((await get(`/shop/new/${id}`)).body, /Still missing:<\/b> the length you have/, metres);
  }
  await send(id, { ...fabric, metres: "980 cm", grams: "" });
  const body = (await get(`/shop/new/${id}`)).body;
  assert.match(body, /9\.8 m/);
  assert.match(body, /Not written yet/);
  assert.match(body, /\/approve/);
});

test("missing details stop the yes, and nothing typed is lost", async () => {
  const id = randomUUID();
  await send(id, { ...kurti, price: "free", "pieces 40": "0", "pieces XL": "-2" });
  const preview = (await get(`/shop/new/${id}`)).body;
  assert.match(preview, /Still missing:<\/b> the price in whole rupees, the number of pieces, the main photo/);
  assert.doesNotMatch(preview, /\/approve/);
  await post(`/shop/new/${id}/approve`, { version: "1", show: "yes" });
  assert.equal((await row(id)).state, "draft");
  assert.match((await get(`/shop/new/${id}/edit`)).body, /value="Green &lt;Sambalpuri&gt; Kurti Set"/);
});

test("a yes to an old preview does not count, and an edit keeps the photos", async () => {
  const id = randomUUID();
  await send(id, kurti, [["main", photo], ["more", photo]]);
  const old = versionOf((await get(`/shop/new/${id}`)).body);
  await send(id, { ...kurti, price: "1700" }, [["main", Buffer.alloc(0)]]);
  assert.equal((await post(`/shop/new/${id}/approve`, { version: old, show: "yes" })).statusCode, 409);
  assert.equal((await row(id)).state, "draft");
  assert.equal((await pool.query("SELECT 1 FROM new_product_photos")).rowCount, 2);
  await post(`/shop/new/${id}/delete`);
  assert.equal(await row(id), undefined);
  assert.equal((await pool.query("SELECT 1 FROM new_product_photos")).rowCount, 0);
});

test("a lost connection is tried again without adding it twice", async () => {
  const id = randomUUID();
  await send(id, kurti, [["main", photo]]);
  store.state.loseNextSave = true;
  await post(`/shop/new/${id}/approve`, { version: "1", show: "yes" });
  await adding.idle();
  assert.match((await get(`/shop/new/${id}`)).body, /It isn’t finished/);
  assert.doesNotMatch((await get("/shop")).body, /sku=BK-004/);
  await send(id, { ...kurti, price: "1" });
  await post(`/shop/new/${id}/delete`);
  await post(`/shop/new/${id}/approve`, { show: "no" });
  await adding.idle();
  const saved = await row(id);
  assert.deepEqual([saved.state, saved.price, saved.code], ["on_website", 1600, "BK-004"]);
  assert.deepEqual([store.state.products.size, await stock()], [1, ["BK-004-40:3", "BK-004-XL:1"]]);
});

test("two copies of the app add a product once", async () => {
  const id = randomUUID();
  await send(id, kurti, [["main", photo]]);
  await pool.query("UPDATE new_products SET state = 'adding', show = true, code = 'BK-004' WHERE id = $1", [id]);
  const other = startAdding(pool, store.shopify, { error: (error) => void errors.push(error) }, new Map(), async () => {});
  adding.wake();
  other.wake();
  await Promise.all([adding.idle(), other.idle()]);
  assert.deepEqual([store.state.saves, (await row(id)).state, errors], [1, "on_website", []]);
});

test("two products approved together get different codes", async () => {
  const ids = [randomUUID(), randomUUID()];
  for (const id of ids) await send(id, kurti, [["main", photo]]);
  await Promise.all(ids.map((id) => post(`/shop/new/${id}/approve`, { version: "1", show: "no" })));
  assert.deepEqual((await Promise.all(ids.map(row))).map((r) => r.code).sort(), ["BK-004", "BK-005"]);
  await adding.idle();
});

test("strangers, odd files and the word handloom are handled", async () => {
  const id = randomUUID();
  assert.match((await send(id, kurti, [["main", photo]], "")).body, /type="password"/);
  assert.equal(await row(id), undefined);
  for (const url of ["/shop/new", `/shop/new/${id}`, `/shop/new/${id}/photo/1`]) assert.match((await get(url, "")).body, /type="password"/);
  assert.equal((await send(id, kurti, [["main", Buffer.from("not a photo")]])).statusCode, 400);
  assert.equal(await row(id), undefined);
  assert.equal((await send(id, { ...kurti, category: "toString" })).headers.location, "/shop/new");
  await send(id, { ...kurti, fabric: "Hand woven cotton" }, [["main", photo]]);
  assert.match((await get(`/shop/new/${id}`)).body, /only if you can prove it/);
});

const website = (code: string) => {
  const m = store.state.metafields.get(`product-of-item-${code}`);
  return m && [m.colour, JSON.parse(m.colours!).map((p: string) => p.slice("product-of-item-".length))];
};

test("another colour is its own product, shown together with the first one", async () => {
  const first = randomUUID();
  await send(first, { ...fabric, colour: "" }, [["main", photo]]);
  await post(`/shop/new/${first}/approve`, { version: "1", show: "yes" });
  await adding.idle();
  assert.match((await get(`/shop/new/${first}`)).body, /same_as=BK-004/);
  await sendColours(pool, store.shopify);
  assert.equal(store.state.metafields.size, 0);

  const form = (await get("/shop/new?same_as=BK-004")).body;
  assert.match(form, /name="title" value="Maroon Sambalpuri Cotton Fabric"/);
  assert.match(form, /name="metre_price" value="255"/);
  assert.match(form, /name="grams" value="145"/);
  assert.match(form, /name="metres" value=""/);
  assert.match(form, /name="first_colour"/);

  const id = randomUUID();
  const blue = { ...fabric, title: "Blue Sambalpuri Cotton Fabric", metres: "9", same_as: "BK-004", colour: "", first_colour: "Maroon" };
  await send(id, blue, [["main", photo]]);
  assert.match((await get(`/shop/new/${id}`)).body, /Still missing:<\/b> the colour\./);
  await send(id, { ...blue, colour: "Blue" });
  const preview = (await get(`/shop/new/${id}`)).body;
  assert.match(preview, /Shown together with: Maroon/);
  await post(`/shop/new/${id}/approve`, { version: versionOf(preview), show: "yes" });
  await adding.idle();
  assert.deepEqual([errors, await stock()], [[], ["BK-004:124", "BK-005:90"]]);

  // Shopify being down for a moment only delays it.
  assert.deepEqual(await colourGroups(pool), { "BK-004+BK-005": "waiting" });
  store.state.coloursDown = true;
  await assert.rejects(sendColours(pool, store.shopify));
  store.state.coloursDown = false;
  await sendColours(pool, store.shopify);
  assert.deepEqual([website("BK-004"), website("BK-005")], [["Maroon", ["BK-004", "BK-005"]], ["Blue", ["BK-004", "BK-005"]]]);

  assert.deepEqual(await colourGroups(pool), { "BK-004+BK-005": "saved_in_shopify" });

  // Nothing is sent twice.
  store.state.metafields.clear();
  await sendColours(pool, store.shopify);
  assert.equal(store.state.metafields.size, 0);
});

test("products already added can be joined, renamed and taken out again", async () => {
  await pool.query("INSERT INTO products (code, name) VALUES ('BK-004', 'Red Saree'), ('BK-005', 'Blue Saree'), ('BK-006', 'Pink Saree')");
  await pool.query("INSERT INTO variants (product_id, sku, size, shopify_inventory_item_id) SELECT id, code, 'Free size', 'item-' || code FROM products WHERE code > 'BK-003'");
  assert.match((await get("/shop/colours/BK-004")).body, /<option value="BK-005">/);
  await post("/shop/colours/BK-004", { "colour BK-004": " Red ", join: "BK-005" });
  await post("/shop/colours/BK-006", { join: "BK-005" });
  await post("/shop/colours/BK-005", { join: "BK-999", "colour BK-005": "Blue" });
  await sendColours(pool, store.shopify);
  const all = ["BK-004", "BK-005", "BK-006"];
  assert.deepEqual(all.map(website), [["Red", all], ["Blue", all], ["Pink Saree", all]]);

  await post("/shop/colours/BK-004", { leave: "BK-004" });
  await post("/shop/colours/BK-005", { leave: "BK-003" });
  await sendColours(pool, store.shopify);
  assert.deepEqual(all.map((c) => website(c)![1]), [["BK-004"], ["BK-005", "BK-006"], ["BK-005", "BK-006"]]);
  assert.match((await post("/shop/colours/BK-004", { join: "BK-005" }, "")).body, /type="password"/);
  assert.match((await get("/shop/colours/BK-004")).body, /has one colour now/);
});
