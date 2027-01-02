import assert from "node:assert/strict";
import { Shopify } from "../src/shopify.js";

/** Stands in for Shopify and its photo storage. */
export function fakeShopify() {
  const state = {
    products: new Map<string, any>(), saves: 0, uploads: [] as string[], loseNextSave: false, notReady: 1,
    channels: [] as string[],
    /** By inventory item, what the theme can read. */
    metafields: new Map<string, Record<string, string>>(), coloursDown: false,
    /** By inventory item. */
    prices: new Map<string, string>(), pricesDown: false,
  };
  const shopify = new Shopify({ store: "s", clientId: "id", clientSecret: "x" }, (async (url: string, init: RequestInit) => {
    const json = (data: unknown) => new Response(JSON.stringify({ data }));
    if (url.endsWith("access_token")) return new Response(JSON.stringify({ access_token: "t", expires_in: 86_399 }));
    if (url === "https://storage.test/") {
      const fields = [...(init.body as FormData).entries()];
      assert.equal(fields.at(-1)![0], "file");
      assert.equal(fields[0]![0], "key");
      state.uploads.push(await (fields.at(-1)![1] as File).text());
      return new Response(null, { status: 201 });
    }
    const { query, variables: v } = JSON.parse(init.body as string);
    if (query.startsWith("{ location")) return json({ location: { id: "loc" } });
    if (query.startsWith("mutation Upload")) {
      return json({ result: { userErrors: [], stagedTargets: [{
        url: "https://storage.test/", resourceUrl: `https://storage.test/${v.input[0].filename}`,
        parameters: [{ name: "key", value: "k" }],
      }] } });
    }
    if (query.startsWith("mutation SaveDraft")) {
      state.saves++;
      state.products.set(v.identifier.handle, v.input);
      if (state.loseNextSave) {
        state.loseNextSave = false;
        throw new Error("connection lost");
      }
      return json({ result: { userErrors: [], product: { variants: { nodes:
        v.input.variants.map((x: any) => ({ sku: x.sku, inventoryItem: { id: `item-${x.sku}` } })) } } } });
    }
    if (query.startsWith("query Owners")) {
      if (state.coloursDown) return new Response("", { status: 503 });
      return json({ nodes: v.ids.map((id: string) => (id === "item-gone" ? null : { variant: { product: { id: `product-of-${id}` } } })) });
    }
    if (query.startsWith("query Prices")) {
      if (state.pricesDown) return new Response("", { status: 503 });
      return json({ nodes: v.ids.map((id: string) => (state.prices.has(id)
        ? { id, variant: { id: `variant-of-${id}`, price: state.prices.get(id), product: { id: "product" } } } : null)) });
    }
    if (query.startsWith("mutation ChangePrice")) {
      assert.equal(v.productId, "product");
      for (const x of v.variants) {
        assert.deepEqual(Object.keys(x), ["id", "price"]);
        state.prices.set(x.id.slice("variant-of-".length), Number(x.price).toFixed(2));
      }
      return json({ result: { userErrors: [], productVariants: v.variants.map((x: any) => ({ price: Number(x.price).toFixed(2) })) } });
    }
    if (query.startsWith("mutation SaveColours")) {
      assert.ok(v.metafields.length <= 25);
      for (const m of v.metafields) state.metafields.set(m.ownerId, { ...state.metafields.get(m.ownerId), [m.key]: m.value });
      return json({ result: { userErrors: [] } });
    }
    if (query.startsWith("{ publications")) {
      return json({ publications: { nodes: [{ id: "shop", name: "Shop" }, { id: "web", name: "Online Store" }] } });
    }
    if (query.startsWith("mutation PutOnWebsite")) {
      assert.ok(state.products.has(v.id));
      assert.deepEqual(v.input, [{ publicationId: "web" }]);
      state.channels.push("Online Store");
      return json({ result: { userErrors: [] } });
    }
    if (query.startsWith("mutation ChangeWords")) {
      assert.deepEqual(Object.keys(v.product), ["id", "title", "descriptionHtml"]);
      const { id, ...words } = v.product;
      Object.assign(state.products.get(id), words);
      return json({ result: { userErrors: [], product: words } });
    }
    if (query.startsWith("mutation Activate")) {
      state.products.get(v.product.id).status = v.product.status;
      return json({ result: { userErrors: [] } });
    }
    const p = state.products.get(v.identifier.handle);
    const photo = state.notReady-- > 0 ? "PROCESSING" : "READY";
    return json({ product: p ? {
      id: v.identifier.handle, channels: { nodes: state.channels.map((name) => ({ publication: { name } })) },
      status: p.status, media: { nodes: p.files.map(() => ({ status: photo })) },
      variants: { nodes: p.variants.map((x: any) => ({
        sku: x.sku, price: Number(x.price).toFixed(2), inventoryQuantity: x.inventoryQuantities[0].quantity, inventoryItem: x.inventoryItem,
      })) },
    } : null });
  }) as unknown as typeof fetch);
  return { state, shopify };
}
