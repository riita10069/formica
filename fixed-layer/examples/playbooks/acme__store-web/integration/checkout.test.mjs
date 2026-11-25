/* global fetch */
// 結合テスト。製品のコードを周りの部品の twin につないで確かめる。rig の services が決済の twin を起動してから流れる。
// 製品のリポジトリの外、固定層の playbook に置くので、builder が書き換えても judge は自分の sandbox で入れ直した版で流す。
import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const { createApp } = await import(pathToFileURL(`${process.cwd()}/server.js`).href);
const payments = process.env.PAYMENTS_URL;

async function withApp(run) {
  const server = createApp({ paymentsUrl: payments });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, body) => {
    const res = await fetch(`${base}${path}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  try {
    await run(call);
  } finally {
    server.close();
  }
}

test("an order charges the payments service once with the cart's total, and empties the cart", () =>
  withApp(async (call) => {
    const shoe = (await call("/api/products", { name: "Trail Shoe", price: 9800 })).body;
    await call("/api/carts/c1/lines", { productId: shoe.id, quantity: 2 });
    const before = (await (await fetch(`${payments}/_twin/charges`)).json()).length;
    const order = await call("/api/carts/c1/checkout", { card: "4242 4242 4242 0000" });
    assert.equal(order.status, 201);
    assert.equal(order.body.amount, 19600);
    const charges = await (await fetch(`${payments}/_twin/charges`)).json();
    assert.equal(charges.length, before + 1);
    assert.equal(charges.at(-1).amount, 19600);
    assert.deepEqual((await call("/api/carts/c1")).body.lines, []);
  }));

test("a declined card charges nothing and keeps the cart", () =>
  withApp(async (call) => {
    const cap = (await call("/api/products", { name: "Cap", price: 2500 })).body;
    await call("/api/carts/c2/lines", { productId: cap.id, quantity: 1 });
    const declined = await call("/api/carts/c2/checkout", { card: "4000 0000 0000 0002" });
    assert.equal(declined.status, 402);
    assert.equal((await call("/api/carts/c2")).body.lines.length, 1);
  }));
