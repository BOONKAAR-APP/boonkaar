import { setTimeout as sleep } from "node:timers/promises";
import type pg from "pg";
import { answerOwner, sendAlerts } from "./assistant.js";
import { sendColours } from "./colours.js";
import { compareCounts } from "./compare.js";
import { handleShopifyEvent, raiseAlert } from "./orders.js";
import type { Shopify } from "./shopify.js";
import type { OwnerMessage } from "./whatsapp-webhook.js";
import type { WhatsApp } from "./whatsapp.js";

const CHECK_EVERY_MS = 30_000;
const COMPARE_EVERY_MS = 6 * 60 * 60_000;
const COMPARE_PAUSE_MS = 2 * 60_000;
const BATCH = 50;
/** After this many failures the owner is told. Tries continue, at most an hour apart. */
const TELL_OWNER_AFTER = 5;

export interface Worker {
  /** Starts work now instead of at the next check. */
  wake(): void;
  stop(): Promise<void>;
}

interface Job {
  table: "incoming_events" | "shopify_pushes" | "whatsapp_messages";
  id: string;
  problem: string;
  run: () => Promise<void>;
}

/** Works through everything that is due. Each job is safe to repeat if it is interrupted. */
export async function runDueJobs(pool: pg.Pool, shopify: Shopify, whatsApp?: WhatsApp): Promise<void> {
  if (whatsApp) await runAll(pool, await dueMessages(pool, whatsApp));
  await runAll(pool, await dueEvents(pool));
  // Read only now, because the alerts above can add stock changes to send.
  await runAll(pool, await duePushes(pool, shopify));
  // Tried again at the next check. Stock never waits for it.
  await sendColours(pool, shopify).catch((error: unknown) => console.error("The colours could not be sent:", error));
  if (whatsApp) await sendAlerts(pool, whatsApp);
}

async function runAll(pool: pg.Pool, jobs: Job[]): Promise<void> {
  for (const job of jobs) {
    try {
      await job.run();
      await pool.query(`UPDATE ${job.table} SET done_at = now(), last_error = NULL WHERE id = $1`, [
        job.id,
      ]);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const { rows } = await pool.query<{ attempts: number }>(
        `UPDATE ${job.table} SET attempts = attempts + 1, last_error = $2,
           next_attempt_at = now() + least(interval '30 seconds' * 2 ^ attempts, interval '1 hour')
         WHERE id = $1 RETURNING attempts`,
        [job.id, reason],
      );
      console.error(`${job.table} ${job.id} failed: ${reason}`);
      if (rows[0]!.attempts >= TELL_OWNER_AFTER) {
        await raiseAlert(pool, `${job.table}:${job.id}`, job.problem);
      }
    }
  }
}

export function startWorker(pool: pg.Pool, shopify: Shopify, whatsApp?: WhatsApp): Worker {
  let running: Promise<void> | undefined;
  let again = false;
  const wake = () => {
    if (running) {
      again = true;
      return;
    }
    running = (async () => {
      do {
        again = false;
        await runDueJobs(pool, shopify, whatsApp);
      } while (again);
    })()
      .catch((error: unknown) => console.error("Background work stopped early:", error))
      .finally(() => {
        running = undefined;
      });
  };
  const stopping = new AbortController();
  let comparing: Promise<void> | undefined;
  const compare = () => {
    comparing ??= compareCounts(pool, shopify, () =>
      sleep(COMPARE_PAUSE_MS, undefined, { signal: stopping.signal }),
    )
      .then(
        (found) => console.log(`Stock comparison finished: ${found.length} differences`),
        (error: unknown) => {
          if (!stopping.signal.aborted) console.error("Stock comparison failed:", error);
        },
      )
      .finally(() => {
        comparing = undefined;
      });
  };
  const timer = setInterval(wake, CHECK_EVERY_MS);
  const compareTimer = setInterval(compare, COMPARE_EVERY_MS);
  wake();
  compare();
  return {
    wake,
    async stop() {
      clearInterval(timer);
      clearInterval(compareTimer);
      stopping.abort();
      again = false;
      await Promise.all([running, comparing]);
    },
  };
}

async function dueMessages(pool: pg.Pool, whatsApp: WhatsApp): Promise<Job[]> {
  const { rows } = await pool.query<{ id: string; message: OwnerMessage }>(
    `SELECT id, message FROM whatsapp_messages
     WHERE done_at IS NULL AND next_attempt_at <= now() ORDER BY id LIMIT ${BATCH}`,
  );
  return rows.map(({ id, message }) => ({
    table: "whatsapp_messages",
    id,
    problem: "I could not answer one of your WhatsApp messages. Please send it again.",
    run: () => answerOwner(pool, whatsApp, message),
  }));
}

async function dueEvents(pool: pg.Pool): Promise<Job[]> {
  const { rows } = await pool.query<{ id: string; topic: string; payload: unknown }>(
    `SELECT id, topic, payload FROM incoming_events
     WHERE done_at IS NULL AND next_attempt_at <= now() ORDER BY id LIMIT ${BATCH}`,
  );
  return rows.map((event) => ({
    table: "incoming_events",
    id: event.id,
    problem: "An online order or refund could not be counted in the stock register. Please check it.",
    run: () => handleShopifyEvent(pool, event.topic, event.payload),
  }));
}

async function duePushes(pool: pg.Pool, shopify: Shopify): Promise<Job[]> {
  const { rows } = await pool.query<{
    id: string; sku: string; change: number; key: string; item: string;
  }>(
    `SELECT p.id, v.sku, p.change, p.idempotency_key AS key, v.shopify_inventory_item_id AS item
     FROM shopify_pushes p JOIN variants v ON v.id = p.variant_id
     WHERE p.done_at IS NULL AND p.next_attempt_at <= now() ORDER BY p.id LIMIT ${BATCH}`,
  );
  return rows.map((push) => ({
    table: "shopify_pushes",
    id: push.id,
    problem: `The website count for ${push.sku} could not be updated. Please check it in Shopify.`,
    run: () => shopify.adjustStock(push.item, push.change, push.key),
  }));
}
