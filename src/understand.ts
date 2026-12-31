import { isByLength } from "./length.js";

/** What the owner's message asks for. Fixed rules only: no AI decides a product, size or quantity. */
export type Request =
  | { kind: "change"; change: "shop_sale" | "stock_in"; code: string; size: string; quantity: number }
  | { kind: "stock"; code?: string }
  | { kind: "low_stock" | "undo" | "help" }
  | { kind: "answer"; answer: "yes" | "no" }
  /** Something needed is missing or unclear. */
  | { kind: "ask"; question: string };

export interface KnownProduct {
  code: string;
  name: string;
  sizes: string[];
}

const COUNT_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
const SOLD = /\b(sold|sale|sell|selling|becha|bechi|bikri)\b/;
const ADDED = /\b(add|added|received|restock|new stock|stock in)\b/;

export function understand(message: string, products: KnownProduct[]): Request {
  const text = message.toLowerCase().replace(/[.,!?;:()]/g, " ").replace(/\s+/g, " ").trim();
  if (/^(yes|y|ok|okay|haan|ha|confirm)$/.test(text)) return { kind: "answer", answer: "yes" };
  if (/^(no|n|nahi|cancel)$/.test(text)) return { kind: "answer", answer: "no" };
  if (/\bundo\b/.test(text)) return { kind: "undo" };
  if (/\blow\b/.test(text)) return { kind: "low_stock" };

  const sold = SOLD.test(text);
  const added = ADDED.test(text);
  if (sold && added) return { kind: "ask", question: "Is this a sale or new stock? Please send one at a time." };
  if (sold || added) return readChange(sold ? "shop_sale" : "stock_in", text, products);

  if (/\b(stock|inventory|left|how many|pieces|available)\b/.test(text)) {
    const found = findProducts(text, products);
    return found.length === 1 ? { kind: "stock", code: found[0]!.code } : { kind: "stock" };
  }
  return { kind: "help" };
}

function readChange(change: "shop_sale" | "stock_in", text: string, products: KnownProduct[]): Request {
  if (/\bnot\b|n['’]t\b/.test(text)) {
    return { kind: "ask", question: "I am not sure what you mean, so I changed nothing. Please write it like: sold 1 BK-002 size 42" };
  }
  const found = findProducts(text, products);
  if (found.length !== 1) {
    const choices = (found.length ? found : products).slice(0, 10).map((p) => `${p.code}: ${p.name}`);
    return { kind: "ask", question: `Which product? Please write it again with the code.\n\n${choices.join("\n")}` };
  }
  const product = found[0]!;
  if (product.sizes.some(isByLength)) {
    return { kind: "ask", question: `${product.code} is fabric, which is counted in metres. Please change it on your shop page. I changed nothing.` };
  }
  // Without the code, "BK-002-42" leaves the size behind.
  let rest = ` ${text.replace(/\bbk[\s-]*\d+/g, " ").replace(/-/g, " ")} `;
  const counts: number[] = [];
  const take = (pattern: RegExp) => {
    rest = rest.replace(pattern, (_all, count: string) => {
      counts.push(COUNT_WORDS.includes(count) ? COUNT_WORDS.indexOf(count) : Number(count));
      return " ";
    });
  };
  // Counts that say they are counts come first, because sizes are numbers too.
  const number = `\\d+|${COUNT_WORDS.join("|")}`;
  take(new RegExp(`\\b(${number})\\s*(?:pcs?|pieces?|nos|qty|sets?)\\b`, "g"));
  take(/\b(?:x|qty|quantity)\s*(\d+)\b/g);
  take(/\b(\d+)\s*x\b/g);
  take(new RegExp(`\\b(${COUNT_WORDS.join("|")})\\b`, "g"));

  const words = rest.split(" ").filter(Boolean);
  const isSize = (word: string) => product.sizes.some((s) => s.toLowerCase() === word);
  const sizes = [...new Set(words.filter(isSize))];
  counts.push(...words.filter((w) => /^\d+$/.test(w) && !isSize(w)).map(Number));

  if (sizes.length > 1) return { kind: "ask", question: "Please send one size at a time." };
  const wanted = sizes[0] ?? (product.sizes.length === 1 ? product.sizes[0]!.toLowerCase() : undefined);
  const size = product.sizes.find((s) => s.toLowerCase() === wanted);
  if (!size) {
    return { kind: "ask", question: `Which size of ${product.code}? It has ${product.sizes.join(", ")}. Please write it again with the size.` };
  }
  if (counts.length > 1) {
    return { kind: "ask", question: `I see more than one number. Please write it like: sold 1 ${product.code} size ${size}` };
  }
  const quantity = counts[0] ?? 1;
  if (quantity < 1 || quantity > 1000) return { kind: "ask", question: "How many pieces? Please write it again with the number." };
  return { kind: "change", change, code: product.code, size, quantity };
}

/** Products the message may mean, by code or by words from the name such as the colour. */
function findProducts(text: string, products: KnownProduct[]): KnownProduct[] {
  const codes = [...text.matchAll(/\bbk[\s-]*(\d+)/g)].map((m) => Number(m[1]));
  if (codes.length) return products.filter((p) => codes.includes(Number(p.code.slice(3))));
  const wordsOf = (p: KnownProduct) => p.name.toLowerCase().split(/[^a-z]+/).filter(Boolean);
  const said = new Set(text.split(/[^a-z]+/));
  // A name begins with its main colour, so "pink" means the pink set and not one with pink pants.
  const byFirstWord = products.filter((p) => said.has(wordsOf(p)[0] ?? ""));
  if (byFirstWord.length) return byFirstWord;
  const telling = (word: string) => said.has(word) && !products.every((p) => wordsOf(p).includes(word));
  return products.filter((p) => wordsOf(p).some((w) => w.length > 3 && telling(w)));
}
