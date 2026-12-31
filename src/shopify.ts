import { sameWords } from "./words.js";

const API_VERSION = "2026-10";
const TIMEOUT_MS = 15_000;
/** What Shopify calls the website among its sales channels. */
export const WEBSITE = "Online Store";
/** Shopify tokens last 24 hours. Renew a little early so none expires mid-request. */
const RENEW_EARLY_MS = 5 * 60_000;

/** What the app is allowed to do in the store. Must match the app's version in Shopify. */
export const REQUIRED_SCOPES = [
  "read_products",
  "write_products",
  "read_inventory",
  "write_inventory",
  "read_locations",
  "read_orders",
  "write_files",
  "read_publications",
  "write_publications",
  "write_content",
  "write_legal_policies",
] as const;

export interface ShopifySettings {
  /** The store name in its address: `my-store` for my-store.myshopify.com. */
  store: string;
  clientId: string;
  clientSecret: string;
}

/** Shopify's reasons for refusing the app's keys. */
const KEY_PROBLEMS = [
  "shop_not_permitted",
  "application_cannot_be_found",
  "app_not_installed",
] as const;

export class ShopifyError extends Error {
  override name = "ShopifyError";
  constructor(
    message: string,
    readonly keyProblem?: (typeof KEY_PROBLEMS)[number],
  ) {
    super(message);
  }
}

/** Returns undefined until all three settings are filled in. */
export function shopifySettings(env = process.env): ShopifySettings | undefined {
  const store = env.SHOPIFY_STORE?.trim();
  const clientId = env.SHOPIFY_CLIENT_ID?.trim();
  const clientSecret = env.SHOPIFY_CLIENT_SECRET?.trim();
  if (!store || !clientId || !clientSecret) return undefined;
  if (!/^[a-z0-9][a-z0-9-]*$/.test(store)) {
    throw new ShopifyError("SHOPIFY_STORE must be only the store name, such as my-store");
  }
  return { store, clientId, clientSecret };
}

export interface Draft {
  handle: string;
  title: string;
  descriptionHtml: string;
  productType: string;
  tags: string[];
  price: number;
  photos: { source: string; alt: string }[];
  variants: { sku: string; size: string; available: number }[];
  pieceGrams?: number;
}

export interface SavedProduct {
  id: string;
  status: string;
  /** The sales channels it has been put on. It shows there only while its status is ACTIVE. */
  channels: string[];
  variants: { sku: string; price: string; pieces: number; tracked: boolean }[];
  /** Shopify's state for each photo: READY once it can be shown. */
  photos: string[];
}

export class Shopify {
  readonly #settings: ShopifySettings;
  readonly #fetch: typeof fetch;
  readonly #base: string;
  #locationId: string | undefined;
  #websiteId: string | undefined;
  #token: Promise<{ value: string; renewAt: number }> | undefined;

  constructor(settings: ShopifySettings, fetcher: typeof fetch = fetch) {
    this.#settings = settings;
    this.#fetch = fetcher;
    this.#base = `https://${settings.store}.myshopify.com/admin`;
  }

  async query<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    let response = await this.#send(query, variables);
    if (response.status === 401) {
      // The token was cancelled early, for example after the app was reinstalled.
      this.#token = undefined;
      response = await this.#send(query, variables);
    }
    if (!response.ok) throw new ShopifyError(`Shopify answered with HTTP ${response.status}`);
    const body = (await response.json()) as { data?: T; errors?: { message: string }[] };
    if (body.errors?.length || !body.data) {
      const reasons = body.errors?.map((e) => e.message).join("; ");
      throw new ShopifyError(`Shopify refused the request: ${reasons || "no data returned"}`);
    }
    return body.data;
  }

  /** Asks the store who it is and which required permissions the app lacks. */
  async checkConnection(): Promise<{ shopName: string; missingScopes: string[] }> {
    const data = await this.query<{
      shop: { name: string };
      currentAppInstallation: { accessScopes: { handle: string }[] };
    }>("{ shop { name } currentAppInstallation { accessScopes { handle } } }");
    const granted = new Set(data.currentAppInstallation.accessScopes.map((s) => s.handle));
    return {
      shopName: data.shop.name,
      // Permission to write includes permission to read.
      missingScopes: REQUIRED_SCOPES.filter(
        (s) => !granted.has(s) && !granted.has(s.replace(/^read_/, "write_")),
      ),
    };
  }

  /** Adds to or takes from the count on the website. Repeats with the same key are ignored. */
  async adjustStock(inventoryItemId: string, change: number, key: string): Promise<void> {
    const locationId = await this.#mainLocation();
    const { result } = await this.query<{ result: { userErrors: { message: string }[] } }>(
      `mutation Adjust($input: InventoryAdjustQuantitiesInput!, $key: String!) {
         result: inventoryAdjustQuantities(input: $input) @idempotent(key: $key) {
           userErrors { field message }
         }
       }`,
      {
        key,
        input: {
          name: "available",
          reason: "correction",
          // Null skips Shopify's old-count check: an online sale may change it at any moment,
          // and adding or subtracting stays correct when it does.
          changes: [{ inventoryItemId, locationId, delta: change, changeFromQuantity: null }],
        },
      },
    );
    throwUserErrors(result.userErrors);
  }

  /** The website's count of every item kept at the main location, by inventory item. */
  async stockCounts(): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    const id = await this.#mainLocation();
    let after: string | null = null;
    do {
      const answer: { location: { inventoryLevels: InventoryPage } } = await this.query(
        `query Counts($id: ID!, $after: String) {
           location(id: $id) {
             inventoryLevels(first: 100, after: $after) {
               nodes { item { id } quantities(names: ["available"]) { quantity } }
               pageInfo { hasNextPage endCursor }
             }
           }
         }`,
        { id, after },
      );
      const { nodes, pageInfo }: InventoryPage = answer.location.inventoryLevels;
      for (const { item, quantities } of nodes) counts.set(item.id, quantities[0]?.quantity ?? 0);
      after = pageInfo.hasNextPage ? pageInfo.endCursor : null;
    } while (after);
    return counts;
  }

  /** Uploads a JPEG and returns the address Shopify uses to attach it to a product. */
  uploadPhoto(filename: string, photo: Buffer): Promise<string> {
    return this.#upload({ filename, mimeType: "image/jpeg", resource: "IMAGE" }, photo);
  }

  /** Puts an mp4 in the store's Files. Shopify then prepares it in the background. */
  async addVideo(filename: string, alt: string, video: Buffer): Promise<void> {
    const originalSource = await this.#upload(
      { filename, mimeType: "video/mp4", resource: "VIDEO", fileSize: String(video.length) }, video);
    const { result } = await this.query<{ result: { userErrors: { message: string }[] } }>(
      `mutation AddVideo($files: [FileCreateInput!]!) {
         result: fileCreate(files: $files) { files { id } userErrors { field message } }
       }`,
      { files: [{ originalSource, filename, alt, contentType: "VIDEO" }] },
    );
    throwUserErrors(result.userErrors);
  }

  /** A video in the store's Files, with the address of its sharpest mp4 once Shopify has prepared it. */
  async readVideo(filename: string): Promise<{ status: string; address?: string } | undefined> {
    const { files } = await this.query<{
      files: { nodes: { fileStatus?: string; sources?: { url: string; format: string; width: number }[] }[] };
    }>(
      `query Video($search: String!) {
         files(first: 5, query: $search) {
           nodes { ... on Video { fileStatus sources { url format width } } }
         }
       }`,
      { search: `filename:"${filename}" AND media_type:VIDEO` },
    );
    const videos = files.nodes.filter((node) => node.fileStatus);
    const video = videos.find((node) => node.fileStatus === "READY") ?? videos.find((node) => node.fileStatus !== "FAILED");
    if (!video) return undefined;
    const best = (video.sources ?? []).filter((x) => x.format === "mp4").sort((a, b) => b.width - a.width)[0];
    return { status: video.fileStatus!, address: best?.url };
  }

  async #upload(
    file: { filename: string; mimeType: string; resource: "IMAGE" | "VIDEO"; fileSize?: string },
    content: Buffer,
  ): Promise<string> {
    const { result } = await this.query<{
      result: {
        stagedTargets: { url: string; resourceUrl: string; parameters: { name: string; value: string }[] }[];
        userErrors: { message: string }[];
      };
    }>(
      `mutation Upload($input: [StagedUploadInput!]!) {
         result: stagedUploadsCreate(input: $input) {
           stagedTargets { url resourceUrl parameters { name value } }
           userErrors { field message }
         }
       }`,
      { input: [{ ...file, httpMethod: "POST" }] },
    );
    throwUserErrors(result.userErrors);
    const target = result.stagedTargets[0]!;
    const form = new FormData();
    for (const { name, value } of target.parameters) form.append(name, value);
    // The storage service ignores any field that comes after the file.
    form.append("file", new Blob([new Uint8Array(content)], { type: file.mimeType }), file.filename);
    const response = await this.#fetch(target.url, {
      method: "POST",
      body: form,
      signal: AbortSignal.timeout(TIMEOUT_MS * 4),
    });
    if (!response.ok) throw new ShopifyError(`Upload of ${file.filename} failed with HTTP ${response.status}`);
    return target.resourceUrl;
  }

  /** Saves a product that customers cannot see. Returns each size's inventory item by SKU. */
  async saveDraft(draft: Draft): Promise<Map<string, string>> {
    const locationId = await this.#mainLocation();
    const { result } = await this.query<{
      result: {
        product: { variants: { nodes: { sku: string; inventoryItem: { id: string } }[] } } | null;
        userErrors: { message: string }[];
      };
    }>(
      `mutation SaveDraft($identifier: ProductSetIdentifiers, $input: ProductSetInput!) {
         result: productSet(identifier: $identifier, input: $input, synchronous: true) {
           product { variants(first: 100) { nodes { sku inventoryItem { id } } } }
           userErrors { field message }
         }
       }`,
      {
        // Saving again under the same handle updates the product instead of adding a second one.
        identifier: { handle: draft.handle },
        input: {
          handle: draft.handle,
          title: draft.title,
          descriptionHtml: draft.descriptionHtml,
          productType: draft.productType,
          vendor: "Boonkaar",
          tags: draft.tags,
          status: "DRAFT",
          files: draft.photos.map(({ source, alt }) => ({
            originalSource: source,
            alt,
            contentType: "IMAGE",
          })),
          productOptions: [
            { name: "Size", position: 1, values: draft.variants.map(({ size }) => ({ name: size })) },
          ],
          variants: draft.variants.map(({ sku, size, available }) => ({
            optionValues: [{ optionName: "Size", name: size }],
            sku,
            price: String(draft.price),
            inventoryPolicy: "DENY",
            inventoryItem: {
              tracked: true,
              ...(draft.pieceGrams && { measurement: { weight: { value: draft.pieceGrams, unit: "GRAMS" } } }),
            },
            inventoryQuantities: [{ locationId, name: "available", quantity: available }],
          })),
        },
      },
    );
    throwUserErrors(result.userErrors);
    if (!result.product) throw new ShopifyError("Shopify did not return the saved product");
    return new Map(result.product.variants.nodes.map((v) => [v.sku, v.inventoryItem.id]));
  }

  async readProduct(handle: string): Promise<SavedProduct | undefined> {
    const { product } = await this.query<{
      product: {
        id: string;
        status: string;
        channels: { nodes: { publication: { name: string } }[] };
        variants: {
          nodes: { sku: string; price: string; inventoryQuantity: number; inventoryItem: { tracked: boolean } }[];
        };
        media: { nodes: { status: string }[] };
      } | null;
    }>(
      `query Saved($identifier: ProductIdentifierInput!) {
         product: productByIdentifier(identifier: $identifier) {
           id
           status
           channels: resourcePublicationsV2(first: 50, onlyPublished: false) { nodes { publication { name } } }
           variants(first: 100) { nodes { sku price inventoryQuantity inventoryItem { tracked } } }
           media(first: 50) { nodes { status } }
         }
       }`,
      { identifier: { handle } },
    );
    return product
      ? {
          id: product.id,
          status: product.status,
          channels: product.channels.nodes.map((c) => c.publication.name),
          variants: product.variants.nodes.map((v) => ({
            sku: v.sku,
            price: v.price,
            pieces: v.inventoryQuantity,
            tracked: v.inventoryItem.tracked,
          })),
          photos: product.media.nodes.map((m) => m.status),
        }
      : undefined;
  }

  /** True while visitors must enter a password to see the website. */
  async websiteIsLocked(): Promise<boolean> {
    const response = await this.#fetch(`https://${this.#settings.store}.myshopify.com/`, {
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const goesTo = response.headers.get("location") ?? "";
    return response.status >= 300 && response.status < 400 && /\/password$/.test(goesTo);
  }

  async createCollection(category: { handle: string; title: string; tags: string[] }): Promise<void> {
    const { result } = await this.query<{ result: { userErrors: { message: string }[] } }>(
      `mutation AddCategory($collection: CollectionCreateInput!) {
         result: collectionCreate(collection: $collection) { userErrors { field message } }
       }`,
      {
        collection: {
          title: category.title,
          handle: category.handle,
          sources: [
            {
              source: {
                title: category.title,
                inclusion: {
                  matchType: "ALL",
                  conditions: [
                    { productTag: { relation: "TAGGED_WITH", values: category.tags, matchType: "ANY" } },
                  ],
                },
              },
            },
          ],
        },
      },
    );
    throwUserErrors(result.userErrors);
  }

  async readCollection(
    handle: string,
  ): Promise<{ id: string; onWebsite: boolean; products: number } | undefined> {
    const website = await this.#website();
    const { collection } = await this.query<{
      collection: { id: string; onWebsite: boolean; productsCount: { count: number } | null } | null;
    }>(
      `query Category($identifier: CollectionIdentifierInput!, $website: ID!) {
         collection: collectionByIdentifier(identifier: $identifier) {
           id
           onWebsite: publishedOnPublication(publicationId: $website)
           productsCount { count }
         }
       }`,
      { identifier: { handle }, website },
    );
    return collection
      ? { id: collection.id, onWebsite: collection.onWebsite, products: collection.productsCount?.count ?? 0 }
      : undefined;
  }

  async readPage(handle: string): Promise<{ id: string; body: string } | undefined> {
    const { pages } = await this.query<{ pages: { nodes: { id: string; handle: string; body: string }[] } }>(
      "query Page($search: String!) { pages(first: 10, query: $search) { nodes { id handle body } } }",
      { search: `handle:${handle}` },
    );
    return pages.nodes.find((p) => p.handle === handle);
  }

  /** Adds a page to the website, or changes the one that has this handle. */
  async savePage(page: { handle: string; title: string; template?: string }, body: string): Promise<void> {
    const saved = await this.readPage(page.handle);
    const words = { title: page.title, body, ...(page.template && { templateSuffix: page.template }) };
    const { result } = await this.query<{ result: { userErrors: { message: string }[] } }>(
      saved
        ? `mutation ChangePage($id: ID!, $page: PageUpdateInput!) {
             result: pageUpdate(id: $id, page: $page) { userErrors { field message } }
           }`
        : `mutation AddPage($page: PageCreateInput!) {
             result: pageCreate(page: $page) { userErrors { field message } }
           }`,
      saved
        ? { id: saved.id, page: words }
        : { page: { ...words, handle: page.handle, isPublished: true } },
    );
    throwUserErrors(result.userErrors);
  }

  async readPolicy(type: string): Promise<string | undefined> {
    const { shop } = await this.query<{ shop: { shopPolicies: { type: string; body: string }[] } }>(
      "query Policies { shop { shopPolicies { type body } } }",
    );
    return shop.shopPolicies.find((p) => p.type === type)?.body;
  }

  async savePolicy(type: string, body: string): Promise<void> {
    const { result } = await this.query<{ result: { userErrors: { message: string }[] } }>(
      `mutation SavePolicy($shopPolicy: ShopPolicyInput!) {
         result: shopPolicyUpdate(shopPolicy: $shopPolicy) { userErrors { field message } }
       }`,
      { shopPolicy: { type, body } },
    );
    throwUserErrors(result.userErrors);
  }

  /** Changes only the product's name and description. Its address, price, stock and photos stay. */
  async changeWords(handle: string, title: string, descriptionHtml: string): Promise<void> {
    const saved = await this.readProduct(handle);
    if (!saved) throw new ShopifyError(`The product ${handle} is not in Shopify`);
    const { result } = await this.query<{
      result: { product: { title: string; descriptionHtml: string } | null; userErrors: { message: string }[] };
    }>(
      `mutation ChangeWords($product: ProductUpdateInput!) {
         result: productUpdate(product: $product) {
           product { title descriptionHtml }
           userErrors { field message }
         }
       }`,
      { product: { id: saved.id, title, descriptionHtml } },
    );
    throwUserErrors(result.userErrors);
    const { product } = result;
    if (product?.title !== title || !sameWords(product.descriptionHtml, descriptionHtml)) {
      throw new ShopifyError(`Shopify did not keep the words of ${handle}`);
    }
  }

  /**
   * Tells the website that these products are one design in different colours, in this order.
   * The theme reads it, and leaves out any product customers cannot see.
   */
  async saveColours(colours: { item: string; colour: string }[]): Promise<void> {
    const { nodes } = await this.query<{ nodes: ({ variant: { product: { id: string } } | null } | null)[] }>(
      "query Owners($ids: [ID!]!) { nodes(ids: $ids) { ... on InventoryItem { variant { product { id } } } } }",
      { ids: colours.map((c) => c.item) },
    );
    const ids = nodes.map((n) => n?.variant?.product.id);
    // A product deleted in Shopify is left out, so it cannot hold up the others.
    const found = ids.filter((id) => id !== undefined);
    const metafields = ids.flatMap((ownerId, i) => ownerId ? [
      { ownerId, namespace: "boonkaar", key: "colour", type: "single_line_text_field", value: colours[i]!.colour },
      { ownerId, namespace: "boonkaar", key: "colours", type: "list.product_reference", value: JSON.stringify(found) },
    ] : []);
    // Shopify takes at most 25 at a time.
    for (let at = 0; at < metafields.length; at += 24) {
      const { result } = await this.query<{ result: { userErrors: { message: string }[] } }>(
        `mutation SaveColours($metafields: [MetafieldsSetInput!]!) {
           result: metafieldsSet(metafields: $metafields) { userErrors { field message } }
         }`,
        { metafields: metafields.slice(at, at + 24) },
      );
      throwUserErrors(result.userErrors);
    }
  }

  /** The price customers pay for each of these items now, by inventory item. */
  async readPrices(items: string[]): Promise<Map<string, { product: string; variant: string; price: string }>> {
    const { nodes } = await this.query<{
      nodes: ({ id: string; variant: { id: string; price: string; product: { id: string } } | null } | null)[];
    }>(
      "query Prices($ids: [ID!]!) { nodes(ids: $ids) { ... on InventoryItem { id variant { id price product { id } } } } }",
      { ids: items },
    );
    return new Map(nodes.flatMap((n) => (n?.variant
      ? [[n.id, { product: n.variant.product.id, variant: n.variant.id, price: n.variant.price }] as const] : [])));
  }

  /** Gives every size of one product the same price, in rupees. Safe to repeat. */
  async changePrice(items: string[], price: number): Promise<void> {
    const saved = [...(await this.readPrices(items)).values()];
    if (saved.length !== items.length || new Set(saved.map((s) => s.product)).size !== 1) {
      throw new ShopifyError("Shopify does not have every size of this product");
    }
    const { result } = await this.query<{
      result: { productVariants: { price: string }[] | null; userErrors: { message: string }[] };
    }>(
      `mutation ChangePrice($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
         result: productVariantsBulkUpdate(productId: $productId, variants: $variants) {
           productVariants { price }
           userErrors { field message }
         }
       }`,
      { productId: saved[0]!.product, variants: saved.map(({ variant }) => ({ id: variant, price: String(price) })) },
    );
    throwUserErrors(result.userErrors);
    if (result.productVariants?.length !== items.length || result.productVariants.some((v) => Number(v.price) !== price)) {
      throw new ShopifyError("Shopify did not keep the new price");
    }
  }

  /** Takes a product out of draft. It appears wherever it has been put, such as the website. */
  async activate(id: string): Promise<void> {
    const { result } = await this.query<{ result: { userErrors: { message: string }[] } }>(
      `mutation Activate($product: ProductUpdateInput!) {
         result: productUpdate(product: $product) { userErrors { field message } }
       }`,
      { product: { id, status: "ACTIVE" } },
    );
    throwUserErrors(result.userErrors);
  }

  /** Lets a product or category appear on the website. */
  async putOnWebsite(id: string): Promise<void> {
    const { result } = await this.query<{ result: { userErrors: { message: string }[] } }>(
      `mutation PutOnWebsite($id: ID!, $input: [PublicationInput!]!) {
         result: publishablePublish(id: $id, input: $input) { userErrors { field message } }
       }`,
      { id, input: [{ publicationId: await this.#website() }] },
    );
    throwUserErrors(result.userErrors);
  }

  async #website(): Promise<string> {
    if (!this.#websiteId) {
      const { publications } = await this.query<{
        publications: { nodes: { id: string; name: string }[] };
      }>("{ publications(first: 50) { nodes { id name } } }");
      const website = publications.nodes.find((p) => p.name === WEBSITE);
      if (!website) throw new ShopifyError("The Online Store sales channel was not found");
      this.#websiteId = website.id;
    }
    return this.#websiteId;
  }

  /** Drops the saved token. A new one picks up permissions the owner has just given. */
  renewToken(): void {
    this.#token = undefined;
  }

  /** Asks Shopify to send order and refund alerts to `address`, unless it already does. */
  async subscribeToOrders(address: string): Promise<void> {
    const wanted = [
      // Only these fields are sent, so no customer details reach the app.
      { topic: "ORDERS_CREATE", includeFields: ["id", "name", "line_items"] },
      { topic: "REFUNDS_CREATE", includeFields: ["id", "order_id", "refund_line_items"] },
    ];
    const { webhookSubscriptions } = await this.query<{
      webhookSubscriptions: { nodes: { topic: string; uri: string }[] };
    }>("{ webhookSubscriptions(first: 100) { nodes { topic uri } } }");
    for (const { topic, includeFields } of wanted) {
      if (webhookSubscriptions.nodes.some((s) => s.topic === topic && s.uri === address)) continue;
      const { result } = await this.query<{ result: { userErrors: { message: string }[] } }>(
        `mutation Subscribe($topic: WebhookSubscriptionTopic!, $input: WebhookSubscriptionInput!) {
           result: webhookSubscriptionCreate(topic: $topic, webhookSubscription: $input) {
             userErrors { field message }
           }
         }`,
        { topic, input: { uri: address, includeFields } },
      );
      throwUserErrors(result.userErrors);
    }
  }

  async #mainLocation(): Promise<string> {
    if (!this.#locationId) {
      const { location } = await this.query<{ location: { id: string } }>("{ location { id } }");
      this.#locationId = location.id;
    }
    return this.#locationId;
  }

  async #send(query: string, variables: Record<string, unknown>): Promise<Response> {
    const token = await this.#accessToken();
    return this.#fetch(`${this.#base}/api/${API_VERSION}/graphql.json`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  }

  async #accessToken(): Promise<string> {
    const saved = await this.#token;
    if (saved && Date.now() < saved.renewAt) return saved.value;
    // Requests that arrive together share one renewal.
    const renewal = this.#requestToken();
    this.#token = renewal;
    try {
      return (await renewal).value;
    } catch (error) {
      if (this.#token === renewal) this.#token = undefined;
      throw error;
    }
  }

  async #requestToken(): Promise<{ value: string; renewAt: number }> {
    const response = await this.#fetch(`${this.#base}/oauth/access_token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: this.#settings.clientId,
        client_secret: this.#settings.clientSecret,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      const text = await response.text();
      const problem = KEY_PROBLEMS.find((code) => text.includes(code));
      throw new ShopifyError(
        `Shopify did not accept the app's keys: ${problem ?? `HTTP ${response.status}`}`,
        problem,
      );
    }
    const body = (await response.json()) as { access_token: string; expires_in: number };
    return {
      value: body.access_token,
      renewAt: Date.now() + body.expires_in * 1000 - RENEW_EARLY_MS,
    };
  }
}

function throwUserErrors(errors: { message: string }[]): void {
  if (errors.length) {
    throw new ShopifyError(`Shopify refused the change: ${errors.map((e) => e.message).join("; ")}`);
  }
}

interface InventoryPage {
  nodes: { item: { id: string }; quantities: { quantity: number }[] }[];
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
}
