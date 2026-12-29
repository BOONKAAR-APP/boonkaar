import assert from "node:assert/strict";
import { test } from "node:test";
import { understand } from "../src/understand.js";

const sizes = ["40", "42", "44", "46"];
const products = [
  { code: "BK-001", name: "Red and Black Sambalpuri Cotton Kurti Set with Pants and Dupatta", sizes },
  { code: "BK-002", name: "Blue Sambalpuri Kurti Set with Red-Pink Pants and Dupatta", sizes },
  { code: "BK-003", name: "Pink Sambalpuri Kurti Set with Black Pants and Dupatta", sizes },
  { code: "BK-004", name: "Green Sambalpuri Saree", sizes: ["FREE"] },
];
const read = (text: string) => understand(text, products);
const sale = (code: string, size: string, quantity: number) => ({ kind: "change", change: "shop_sale", code, size, quantity });

test("a shop sale is read in many ways of writing it", () => {
  for (const text of [
    "sold 1 BK-002 size 42", "Sold BK-002-42", "bk002 42 sold", "sold bk 002, size 42.", "sold blue 42",
    "blue kurti size 42 1 pc sold", "42 blue sold x1", "ek nahi, sold one blue 42",
  ]) assert.deepEqual(read(text), sale("BK-002", "42", 1), text);
  assert.deepEqual(read("sold 2 pink 44"), sale("BK-003", "44", 2));
  assert.deepEqual(read("sold two pieces of red 40"), sale("BK-001", "40", 2));
  assert.deepEqual(read("sold green saree"), sale("BK-004", "FREE", 1));
});

test("a count that looks like a size is still a count when it says so", () => {
  assert.deepEqual(read("add 40 pieces bk-002 size 42"), { kind: "change", change: "stock_in", code: "BK-002", size: "42", quantity: 40 });
});

test("anything unclear is asked, never guessed", () => {
  for (const text of [
    "sold 1 size 42", "sold black 42", "sold red pink 42", "sold blue", "sold blue 38", "sold blue 40 and 42", "sold 2 3 blue 42",
    "sold 0 blue 42", "blue 42 not sold", "didn't sell blue 42", "sold bk-009 42", "sold 1 blue and 1 pink 42", "sold blue 42 add 2",
  ]) assert.equal(read(text).kind, "ask", text);
});

test("other messages", () => {
  assert.deepEqual(read("stock"), { kind: "stock" });
  assert.deepEqual(read("how many blue left?"), { kind: "stock", code: "BK-002" });
  assert.deepEqual(read("Low stock"), { kind: "low_stock" });
  assert.deepEqual(read("undo"), { kind: "undo" });
  assert.deepEqual(read("Yes"), { kind: "answer", answer: "yes" });
  assert.deepEqual(read("hello"), { kind: "help" });
});
