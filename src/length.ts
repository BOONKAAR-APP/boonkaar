/**
 * Fabric sold by length. One piece of stock is 10 cm, so 1.6 m is 16 pieces everywhere:
 * in the register, in Shopify and in an order. The website theme looks for this size name too.
 */
export const TEN_CM = "10 cm";
export const isByLength = (size: string | null | undefined): boolean => size === TEN_CM;

export const metres = (pieces: number) => `${pieces / 10} m`;

/**
 * The owner and the customers see the price of 1 metre. Shopify keeps the price of one piece, which is 10 cm.
 * Any metre price in whole rupees is exact there, because Shopify keeps two decimals.
 */
export const pieceFromMetre = (price: number) => price / 10;
export const metreFromPiece = (price: number) => Math.round(price * 1_000) / 100;

export const rupees = (price: number) =>
  `₹${price.toLocaleString("en-IN", { minimumFractionDigits: Number.isInteger(price) ? 0 : 2, maximumFractionDigits: 2 })}`;

/** Lets the owner see what the website will work out. `price` is for 1 metre. */
export const lengthExample = (price: number) => `1.6 m will cost ${rupees(Math.round(price * 160) / 100)}`;

/** A quantity in the owner's words: metres for fabric, pieces for everything else. */
export const amount = (pieces: number, size: string | null | undefined) =>
  isByLength(size) ? metres(pieces) : pieces === 1 ? "1 piece" : `${pieces} pieces`;

/** The product and its size. Fabric has no size to name. */
export const nameWithSize = (name: string, size: string) => (isByLength(size) ? name : `${name}, size ${size}`);

const MOST = 999;

/**
 * Reads a length such as "12.5", "12,5 m" or "160 cm" as a number of 10 cm pieces.
 * A length in between goes down when cloth arrives and up when it is sold,
 * so the website never offers cloth that is not there.
 */
export function readLength(text: string | undefined, round: "down" | "up"): number | undefined {
  const [, number, unit] = text?.trim().toLowerCase().match(/^(\d{1,4}(?:[.,]\d{1,3})?)\s*(m|cm|metres?|meters?)?$/) ?? [];
  if (!number) return undefined;
  const millimetres = Math.round(Number(number.replace(",", ".")) * (unit === "cm" ? 10 : 1_000));
  const pieces = round === "down" ? Math.floor(millimetres / 100) : Math.ceil(millimetres / 100);
  return pieces >= 1 && pieces <= MOST ? pieces : undefined;
}
