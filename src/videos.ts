import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Shopify } from "./shopify.js";

/** Videos the website's design plays. They are kept in `videos/` and copied once into the store's Files. */
export const VIDEOS = ["boonkaar-weaving-wide-sambalpuri.mp4", "boonkaar-weaving-phone-sambalpuri.mp4"] as const;
const ALT = "Animation: how Sambalpuri cloth is tied, dyed and woven";

/**
 * Adds a video that is missing from the store and waits until Shopify has prepared it.
 * Returns the address the theme plays it from, or undefined when Shopify is still working on it.
 */
export async function ensureVideo(
  shopify: Shopify,
  folder: string,
  filename: string,
  wait: () => Promise<unknown> = () => sleep(10_000),
  tries = 30,
): Promise<string | undefined> {
  let video = await shopify.readVideo(filename);
  if (!video) await shopify.addVideo(filename, ALT, await readFile(join(folder, filename)));
  for (let i = 0; i < tries && !(video?.status === "READY" && video.address); i++) {
    await wait();
    video = await shopify.readVideo(filename);
  }
  return video?.status === "READY" ? video.address : undefined;
}
