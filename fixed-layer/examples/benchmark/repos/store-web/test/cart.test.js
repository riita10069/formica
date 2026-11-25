import assert from "node:assert/strict";
import { test } from "node:test";
import { formatYen, search, total, validProduct } from "../lib/cart.js";

const products = [{ id: 1, name: "Running Shoe", price: 8900 }, { id: 2, name: "Rain Jacket", price: 12000 }];

test("formats yen with separators", () => assert.equal(formatYen(1234567), "¥1,234,567"));
test("searches by part of a name, ignoring case, and finds nothing for an empty query", () => {
  assert.deepEqual(search(products, "shoe").map((p) => p.id), [1]);
  assert.deepEqual(search(products, "  "), []);
});
test("totals a cart and refuses quantities out of range", () => {
  assert.equal(total([{ productId: 1, quantity: 2 }, { productId: 2, quantity: 1 }], products), 29800);
  assert.throws(() => total([{ productId: 1, quantity: 0 }], products), /quantity/);
});
test("validates a new product", () => {
  assert.equal(validProduct({ name: "Cap", price: 2500 }), undefined);
  assert.match(validProduct({ name: "", price: 2500 }), /name/);
  assert.match(validProduct({ name: "Cap", price: 1.5 }), /price/);
});
