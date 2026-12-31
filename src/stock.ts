import type pg from "pg";
import { inTransaction } from "./db.js";

/** Whether each kind of event adds pieces (+1) or removes them (-1). */
const DIRECTION = {
  stock_in: 1,
  shop_sale: -1,
  online_sale: -1,
  online_cancel: 1,
  return_good: 1,
  damaged: -1,
} as const;

/** Shopify has already changed its own count for these, so they are not sent back to it. */
const ALREADY_IN_SHOPIFY: readonly string[] = ["online_sale", "online_cancel"];

export type StockEvent =
  | { source: keyof typeof DIRECTION; sku: string; quantity: number; reference: string }
  /** An approved count correction. `change` may be positive or negative. */
  | {
      source: "correction"; sku: string; change: number; reference: string;
      /** The count the owner was looking at. Nothing changes when a sale has moved it since. */
      expected?: number;
    };

export interface Movement {
  id: string;
  sku: string;
  previous: number;
  change: number;
  current: number;
}

export type StockResult =
  | { status: "applied" | "duplicate"; movement: Movement }
  /** The same reference was already used for a different quantity. */
  | { status: "conflict"; movement: Movement }
  | { status: "insufficient"; sku: string; available: number; requested: number }
  | { status: "moved"; sku: string; available: number }
  | { status: "unknown_sku"; sku: string };

export type UndoResult = StockResult | { status: "unknown_movement" } | { status: "cannot_undo" };

interface MovementRow {
  id: string;
  source: string;
  previous_quantity: number;
  change: number;
  new_quantity: number;
}

const COLUMNS = "id, source, previous_quantity, change, new_quantity";

const toMovement = (sku: string, row: MovementRow): Movement => ({
  id: row.id,
  sku,
  previous: row.previous_quantity,
  change: row.change,
  current: row.new_quantity,
});

function requireWhole(value: number, name: string): void {
  if (!Number.isInteger(value)) throw new RangeError(`${name} must be a whole number`);
}

/** Records one stock event for one size. Safe to call again with the same reference. */
export async function recordStock(pool: pg.Pool, event: StockEvent): Promise<StockResult> {
  let change: number;
  if (event.source === "correction") {
    requireWhole(event.change, "change");
    if (event.change === 0) throw new RangeError("change must not be zero");
    change = event.change;
  } else {
    requireWhole(event.quantity, "quantity");
    if (event.quantity <= 0) throw new RangeError("quantity must be more than zero");
    change = DIRECTION[event.source] * event.quantity;
  }

  return inTransaction(pool, async (client) => {
    const level = await lockLevel(client, event.sku);
    if (!level) return { status: "unknown_sku", sku: event.sku };

    // Checked after the lock, so two copies of one event cannot both pass.
    const { rows } = await client.query<MovementRow>(
      `SELECT ${COLUMNS} FROM stock_movements
       WHERE variant_id = $1 AND source = $2 AND reference = $3`,
      [level.variantId, event.source, event.reference],
    );
    const earlier = rows[0];
    if (earlier) {
      return {
        status: earlier.change === change ? "duplicate" : "conflict",
        movement: toMovement(event.sku, earlier),
      };
    }
    if (event.source === "correction" && event.expected !== undefined && event.expected !== level.available) {
      return { status: "moved", sku: event.sku, available: level.available };
    }
    return apply(client, level, event.sku, change, event.source, event.reference);
  });
}

/** Reverses an earlier movement by adding an opposite line. Works once per movement. */
export async function undoMovement(
  pool: pg.Pool,
  movementId: string,
  reference: string,
): Promise<UndoResult> {
  return inTransaction(pool, async (client) => {
    const { rows } = await client.query<MovementRow & { sku: string }>(
      `SELECT m.id, m.source, m.previous_quantity, m.change, m.new_quantity, v.sku
       FROM stock_movements m JOIN variants v ON v.id = m.variant_id WHERE m.id = $1`,
      [movementId],
    );
    const original = rows[0];
    if (!original) return { status: "unknown_movement" };
    if (original.source === "undo" || ALREADY_IN_SHOPIFY.includes(original.source)) {
      return { status: "cannot_undo" };
    }

    const level = await lockLevel(client, original.sku);
    if (!level) return { status: "unknown_sku", sku: original.sku };

    const undone = await client.query<MovementRow>(
      `SELECT ${COLUMNS} FROM stock_movements WHERE undoes_id = $1`,
      [movementId],
    );
    if (undone.rows[0]) {
      return { status: "duplicate", movement: toMovement(original.sku, undone.rows[0]) };
    }
    return apply(client, level, original.sku, -original.change, "undo", reference, movementId);
  });
}

/** Queues a stock change for Shopify. Does nothing for a size that is not listed there. */
export async function queueForShopify(
  client: pg.Pool | pg.PoolClient,
  sku: string,
  change: number,
  reference: string,
): Promise<void> {
  await client.query(
    `INSERT INTO shopify_pushes (reference, variant_id, change)
     SELECT $1, id, $2 FROM variants WHERE sku = $3 AND shopify_inventory_item_id IS NOT NULL
     ON CONFLICT (reference) DO NOTHING`,
    [reference, change, sku],
  );
}

interface Level {
  variantId: string;
  available: number;
}

/** Holds this size's count until the transaction ends, so changes happen one at a time. */
async function lockLevel(client: pg.PoolClient, sku: string): Promise<Level | undefined> {
  const { rows } = await client.query<Level>(
    `SELECT l.variant_id AS "variantId", l.available
     FROM stock_levels l JOIN variants v ON v.id = l.variant_id
     WHERE v.sku = $1 FOR UPDATE OF l`,
    [sku],
  );
  return rows[0];
}

async function apply(
  client: pg.PoolClient,
  level: Level,
  sku: string,
  change: number,
  source: string,
  reference: string,
  undoesId: string | null = null,
): Promise<StockResult> {
  const current = level.available + change;
  if (current < 0) {
    return { status: "insufficient", sku, available: level.available, requested: -change };
  }
  await client.query("UPDATE stock_levels SET available = $2 WHERE variant_id = $1", [
    level.variantId,
    current,
  ]);
  const { rows } = await client.query<MovementRow>(
    `INSERT INTO stock_movements
       (variant_id, source, reference, previous_quantity, change, new_quantity, undoes_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${COLUMNS}`,
    [level.variantId, source, reference, level.available, change, current, undoesId],
  );
  const movement = toMovement(sku, rows[0]!);
  if (!ALREADY_IN_SHOPIFY.includes(source)) {
    await queueForShopify(client, sku, change, `movement:${movement.id}`);
  }
  return { status: "applied", movement };
}
