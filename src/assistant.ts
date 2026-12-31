import type pg from "pg";
import { TEN_CM } from "./length.js";
import { recordStock, undoMovement } from "./stock.js";
import { type KnownProduct, understand } from "./understand.js";
import type { OwnerMessage } from "./whatsapp-webhook.js";
import { type Button, type WhatsApp, WhatsAppError } from "./whatsapp.js";

const LOW_STOCK = 2;
const HELP = `You can write:

*sold 1 BK-002 size 42* when you sell a piece in the shop
*sold blue 42* works too
*add 3 BK-002 size 42* when new pieces arrive
*stock* to see every size
*low stock* to see what is running out
*undo* to take back the last change

I always ask you to confirm before I change any stock. Please keep billing in Vyapar as usual.`;

interface Reply {
  text: string;
  buttons?: Button[];
}

interface StockRequest {
  id: string;
  kind: "shop_sale" | "stock_in" | "undo";
  sku: string;
  quantity: number;
  movement_id: string | null;
  answer: "yes" | "no" | null;
}

/** Answers one message from the owner. Safe to repeat: no message can change stock twice. */
export async function answerOwner(pool: pg.Pool, whatsApp: WhatsApp, message: OwnerMessage): Promise<void> {
  const { text, buttons } = await prepareReply(pool, message);
  try {
    await whatsApp.send(text, buttons);
  } catch (error) {
    // The message is over a day old. The change is recorded, and there is no way to answer now.
    if (!(error instanceof WhatsAppError && error.windowClosed)) throw error;
  }
}

async function prepareReply(pool: pg.Pool, message: OwnerMessage): Promise<Reply> {
  const button = message.interactive?.button_reply?.id.match(/^(yes|no):(\d+)$/);
  if (button) return decide(pool, button[2]!, button[1] as "yes" | "no");
  if (message.type !== "text" || !message.text) {
    return { text: "I can read only written messages for now. Photos will come in a later step." };
  }

  const products = await knownProducts(pool);
  const request = understand(message.text.body, products);
  switch (request.kind) {
    case "help":
      return { text: HELP };
    case "ask":
      return { text: request.question };
    case "stock":
      return { text: await stockList(pool, request.code) };
    case "low_stock":
      return { text: await stockList(pool, undefined, LOW_STOCK) };
    case "answer": {
      const { rows } = await pool.query<{ id: string }>(
        "SELECT id FROM stock_requests WHERE answer IS NULL AND asked_at > now() - interval '1 day'",
      );
      if (rows.length === 1) return decide(pool, rows[0]!.id, request.answer);
      return { text: rows.length ? "More than one question is open. Please tap the button under the right one." : "There is nothing waiting for your answer." };
    }
    case "undo":
      return askUndo(pool, message.id);
    case "change": {
      const { rows } = await pool.query<{ sku: string; available: number }>(
        `SELECT v.sku, s.available FROM variants v JOIN products p ON p.id = v.product_id
         JOIN stock_levels s ON s.variant_id = v.id WHERE p.code = $1 AND v.size = $2`,
        [request.code, request.size],
      );
      const { sku, available } = rows[0]!;
      const name = await describe(pool, sku);
      if (request.change === "shop_sale" && available < request.quantity) {
        return { text: `I changed nothing. ${name} has only ${pieces(available)} on the online shelf, not ${request.quantity}.` };
      }
      const id = await saveRequest(pool, message.id, request.change, sku, request.quantity, null);
      const question = request.change === "shop_sale"
        ? `Shop sale: ${pieces(request.quantity)} of ${name}. The count goes from ${available} to ${available - request.quantity}. Is this right?`
        : `New stock: ${pieces(request.quantity)} of ${name}. The count goes from ${available} to ${available + request.quantity}. Is this right?`;
      return withButtons(id, question);
    }
  }
}

async function askUndo(pool: pg.Pool, messageId: string): Promise<Reply> {
  const { rows } = await pool.query<{ id: string; sku: string; change: number }>(
    `SELECT m.id, v.sku, m.change FROM stock_movements m JOIN variants v ON v.id = m.variant_id
     WHERE m.source IN ('shop_sale', 'stock_in') AND m.reference LIKE 'whatsapp:%'
       AND NOT EXISTS (SELECT 1 FROM stock_movements u WHERE u.undoes_id = m.id)
     ORDER BY m.id DESC LIMIT 1`,
  );
  const last = rows[0];
  if (!last) return { text: "There is no change from WhatsApp to take back." };
  const id = await saveRequest(pool, messageId, "undo", last.sku, Math.abs(last.change), last.id);
  const what = last.change < 0 ? "the shop sale" : "the new stock";
  return withButtons(id, `Take back ${what} of ${pieces(Math.abs(last.change))} of ${await describe(pool, last.sku)}?`);
}

/** Carries out or drops a request. A second tap gives the same answer and changes nothing. */
async function decide(pool: pg.Pool, id: string, answer: "yes" | "no"): Promise<Reply> {
  const { rows } = await pool.query<StockRequest>(
    `UPDATE stock_requests SET answer = coalesce(answer,
       CASE WHEN asked_at > now() - interval '1 day' THEN $2 END)
     WHERE id = $1 RETURNING id, kind, sku, quantity, movement_id, answer`,
    [id, answer],
  );
  const request = rows[0];
  if (!request) return { text: "I could not find that question. Please send your message again." };
  if (!request.answer) return { text: "That question is more than a day old, so I changed nothing. Please send your message again." };
  if (request.answer === "no") {
    return { text: answer === "no" ? "Okay, I changed nothing." : "You already said No to that one, so I changed nothing. Please send your message again." };
  }

  const reference = `whatsapp:${request.id}`;
  const result = request.kind === "undo"
    ? await undoMovement(pool, request.movement_id!, reference)
    : await recordStock(pool, { source: request.kind, sku: request.sku, quantity: request.quantity, reference });
  const name = await describe(pool, request.sku);
  switch (result.status) {
    case "applied":
    case "duplicate": {
      const { previous, current } = result.movement;
      const earlier = answer === "no" ? "This was already done when you said Yes. Write *undo* to take it back.\n\n" : "";
      return { text: `${earlier}Done. ${name}: ${previous} → ${current}. The website count changes too.` };
    }
    case "insufficient":
      return { text: `I changed nothing. ${name} now has only ${pieces(result.available)} left. Please check the shelf.` };
    default:
      return { text: "I could not make that change, so nothing is different. Please check the product." };
  }
}

/** Sends the owner any problems found since the last time, if they wrote in the last day. */
export async function sendAlerts(pool: pg.Pool, whatsApp: WhatsApp): Promise<void> {
  const { rows } = await pool.query<{ id: string; message: string }>(
    `SELECT id, message FROM alerts WHERE sent_at IS NULL AND resolved_at IS NULL
       AND EXISTS (SELECT 1 FROM whatsapp_messages WHERE received_at > now() - interval '1 day')
     ORDER BY id LIMIT 10`,
  );
  for (const { id, message } of rows) {
    await whatsApp.send(`Please check: ${message}`);
    await pool.query("UPDATE alerts SET sent_at = now() WHERE id = $1", [id]);
  }
}

async function saveRequest(
  pool: pg.Pool, messageId: string, kind: StockRequest["kind"], sku: string, quantity: number, movementId: string | null,
): Promise<string> {
  // The same message, handled again after a lost connection, keeps its first question.
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO stock_requests (message_id, kind, sku, quantity, movement_id) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (message_id) DO UPDATE SET message_id = excluded.message_id RETURNING id`,
    [messageId, kind, sku, quantity, movementId],
  );
  return rows[0]!.id;
}

const withButtons = (id: string, text: string): Reply => ({
  text,
  buttons: [{ id: `yes:${id}`, title: "Yes" }, { id: `no:${id}`, title: "No" }],
});

const pieces = (count: number) => (count === 1 ? "1 piece" : `${count} pieces`);

async function describe(pool: pg.Pool, sku: string): Promise<string> {
  const { rows } = await pool.query<{ code: string; name: string; size: string }>(
    "SELECT p.code, p.name, v.size FROM variants v JOIN products p ON p.id = v.product_id WHERE v.sku = $1",
    [sku],
  );
  const { code, name, size } = rows[0]!;
  return `${name} (${code}), size ${size}`;
}

async function knownProducts(pool: pg.Pool): Promise<KnownProduct[]> {
  const { rows } = await pool.query<KnownProduct>(
    `SELECT p.code, p.name, array_agg(v.size ORDER BY v.id) AS sizes
     FROM products p JOIN variants v ON v.product_id = p.id GROUP BY p.id ORDER BY p.id`,
  );
  return rows;
}

async function stockList(pool: pg.Pool, code?: string, atMost?: number): Promise<string> {
  const { rows } = await pool.query<{ code: string; name: string; sizes: string }>(
    `SELECT p.code, p.name, string_agg(CASE WHEN v.size = $3 THEN trim_scale(s.available / 10.0) || ' m'
       ELSE v.size || ': ' || s.available END, '\n' ORDER BY v.id) AS sizes
     FROM products p JOIN variants v ON v.product_id = p.id JOIN stock_levels s ON s.variant_id = v.id
     WHERE ($1::text IS NULL OR p.code = $1) AND ($2::int IS NULL OR s.available <= $2)
     GROUP BY p.id ORDER BY p.id LIMIT 25`,
    [code ?? null, atMost ?? null, TEN_CM],
  );
  if (!rows.length) return atMost === undefined ? "There are no products yet." : `Every size has more than ${atMost} pieces.`;
  const list = rows.map((r) => `*${r.code}* ${r.name}\n${r.sizes}`).join("\n\n");
  return atMost === undefined ? `Online shelf, size and pieces:\n\n${list}` : `Sizes with ${atMost} pieces or fewer:\n\n${list}`;
}
