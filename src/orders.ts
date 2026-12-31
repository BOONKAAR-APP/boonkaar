import type pg from "pg";
import { isByLength, metres } from "./length.js";
import { queueForShopify, recordStock } from "./stock.js";

interface LineItem {
  id: number;
  sku: string | null;
  quantity: number;
  /** The size. */
  variant_title?: string | null;
}
/** Fabric in metres, everything else as a plain number. */
const quantityOf = (line: LineItem, pieces = line.quantity) => (isByLength(line.variant_title) ? metres(pieces) : String(pieces));
interface Order {
  name: string;
  line_items: LineItem[];
}
interface Refund {
  refund_line_items: {
    id: number;
    quantity: number;
    restock_type: "cancel" | "return" | "legacy_restock" | "no_restock";
    line_item_id: number;
    line_item: LineItem;
  }[];
}

/** Applies one saved Shopify alert to the stock ledger. Safe to repeat. */
export async function handleShopifyEvent(
  pool: pg.Pool,
  topic: string,
  payload: unknown,
): Promise<void> {
  if (topic === "orders/create") return orderPlaced(pool, payload as Order);
  if (topic === "refunds/create") return itemsRefunded(pool, payload as Refund);
  throw new Error(`No rule for Shopify topic ${topic}`);
}

async function orderPlaced(pool: pg.Pool, order: Order): Promise<void> {
  for (const line of order.line_items) {
    const reference = `line:${line.id}`;
    const sku = line.sku?.trim();
    if (!sku) {
      await raiseAlert(pool, `no-code:${line.id}`,
        `Order ${order.name} has an item with no product code. Its stock was not changed.`);
      continue;
    }
    const result = await recordStock(pool, {
      source: "online_sale", sku, quantity: line.quantity, reference,
    });
    if (result.status === "insufficient") {
      await raiseAlert(pool, `oversold:${line.id}`,
        `Order ${order.name} needs ${quantityOf(line)} of ${sku}, but only ${quantityOf(line, result.available)} ` +
        `should be left. Please check the shelf before you pack it.`);
    } else if (result.status === "unknown_sku") {
      await raiseAlert(pool, `unknown:${line.id}`,
        `Order ${order.name} has ${sku}, which is not in the stock register. Nothing was changed.`);
    }
  }
}

async function itemsRefunded(pool: pg.Pool, refund: Refund): Promise<void> {
  for (const item of refund.refund_line_items) {
    const sku = item.line_item.sku?.trim();
    if (!sku || item.restock_type === "no_restock") continue;

    if (item.restock_type === "cancel") {
      // Only give back pieces that this order really took.
      const { rowCount } = await pool.query(
        `SELECT 1 FROM stock_movements m JOIN variants v ON v.id = m.variant_id
         WHERE v.sku = $1 AND m.source = 'online_sale' AND m.reference = $2`,
        [sku, `line:${item.line_item_id}`],
      );
      // The order alert may simply arrive later, so this is tried again.
      if (!rowCount) throw new Error(`Sale of ${sku} is not recorded yet, so it cannot be cancelled`);
      await recordStock(pool, {
        source: "online_cancel", sku, quantity: item.quantity, reference: `refund:${item.id}`,
      });
      continue;
    }

    // Shopify has put the returned piece back on sale. Take it off until its condition is checked.
    await queueForShopify(pool, sku, -item.quantity, `return-hold:${item.id}`);
    await raiseAlert(pool, `return:${item.id}`,
      `${quantityOf(item.line_item, item.quantity)} of ${sku} is marked as returned. Check its condition, then tell me ` +
      `whether it is good or damaged. It is not on sale until then.`);
  }
}

/** Saves a message for the owner once, however often the same problem is met. */
export async function raiseAlert(pool: pg.Pool, reference: string, message: string): Promise<void> {
  await pool.query(
    "INSERT INTO alerts (reference, message) VALUES ($1, $2) ON CONFLICT (reference) DO NOTHING",
    [reference, message],
  );
}
