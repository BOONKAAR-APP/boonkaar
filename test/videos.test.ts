import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Shopify } from "../src/shopify.js";
import { ensureVideo } from "../src/videos.js";

test("a video is uploaded before it is saved, only once, and its sharpest mp4 is returned", async () => {
  const steps: string[] = [];
  let reads = 0;
  const shopify = new Shopify({ store: "s", clientId: "id", clientSecret: "x" }, (async (url: string, init: RequestInit) => {
    const json = (data: unknown) => new Response(JSON.stringify({ data }));
    if (url.endsWith("access_token")) return new Response(JSON.stringify({ access_token: "t", expires_in: 86_399 }));
    if (url === "https://storage.test/") {
      steps.push("stored " + (await ((init.body as FormData).get("file") as File).text()));
      return new Response(null, { status: 204 });
    }
    const { query, variables: v } = JSON.parse(init.body as string);
    if (query.startsWith("mutation Upload")) {
      assert.deepEqual(v.input, [{ filename: "a.mp4", mimeType: "video/mp4", resource: "VIDEO", fileSize: "5", httpMethod: "POST" }]);
      return json({ result: { userErrors: [], stagedTargets: [{ url: "https://storage.test/", resourceUrl: "https://storage.test/a", parameters: [] }] } });
    }
    if (query.startsWith("mutation AddVideo")) {
      assert.equal(v.files[0].originalSource, "https://storage.test/a");
      assert.equal(v.files[0].contentType, "VIDEO");
      steps.push("saved");
      return json({ result: { userErrors: [] } });
    }
    assert.ok(query.startsWith("query Video"));
    // An index delay, then processing, then ready. A photo with the same name has no status.
    const node = [undefined, undefined, { fileStatus: "PROCESSING", sources: [] }][reads++];
    if (reads <= 3) return json({ files: { nodes: node ? [{}, node] : [] } });
    return json({ files: { nodes: [{ fileStatus: "READY", sources: [
      { url: "low", format: "mp4", width: 480 }, { url: "list", format: "m3u8", width: 1600 }, { url: "best", format: "mp4", width: 1600 },
    ] }] } });
  }) as unknown as typeof fetch);
  const folder = await mkdtemp(join(tmpdir(), "video-"));
  await writeFile(join(folder, "a.mp4"), "movie");
  assert.equal(await ensureVideo(shopify, folder, "a.mp4", async () => {}), "best");
  assert.equal(await ensureVideo(shopify, folder, "a.mp4", async () => {}), "best");
  assert.deepEqual(steps, ["stored movie", "saved"]);
});
