// acme の店の Web アプリ。商品を名前で探し、カートに入れ、決済のサービスを通して注文する。依存の package は使わない。
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { formatYen, search, total, validProduct } from "./lib/cart.js";

const PAGE = readFileSync(new URL("./public/index.html", import.meta.url), "utf8");

export function createApp({ database = ":memory:", paymentsUrl = process.env.PAYMENTS_URL ?? "http://127.0.0.1:4100", seed } = {}) {
  const db = new DatabaseSync(database);
  db.exec(`CREATE TABLE IF NOT EXISTS products (id INTEGER PRIMARY KEY, name TEXT NOT NULL, price INTEGER NOT NULL);
           CREATE TABLE IF NOT EXISTS lines (cart TEXT NOT NULL, product_id INTEGER NOT NULL, quantity INTEGER NOT NULL, PRIMARY KEY (cart, product_id));
           CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY, cart TEXT NOT NULL, amount INTEGER NOT NULL, charge TEXT NOT NULL);`);
  if (seed !== undefined && db.prepare("SELECT count(*) AS n FROM products").get().n === 0) {
    for (const p of seed) db.prepare("INSERT INTO products (name, price) VALUES (?, ?)").run(p.name, p.price);
  }
  const products = () => db.prepare("SELECT id, name, price FROM products ORDER BY id").all();
  const cartOf = (cart) => {
    const lines = db.prepare("SELECT product_id AS productId, quantity FROM lines WHERE cart = ? ORDER BY product_id").all(cart);
    const all = products();
    const amount = total(lines, all);
    return { lines: lines.map((l) => ({ ...l, name: all.find((p) => p.id === l.productId).name })), total: amount, totalText: formatYen(amount) };
  };

  return createServer(async (request, response) => {
    const url = new URL(request.url, "http://store");
    const send = (status, body) => response.writeHead(status, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(body));
    let body = {};
    if (request.method === "POST") {
      let raw = "";
      for await (const chunk of request) raw += chunk;
      try {
        body = raw === "" ? {} : JSON.parse(raw);
      } catch {
        return send(400, { error: "the body is not JSON" });
      }
    }
    try {
      if (url.pathname === "/healthz") return send(200, { ok: true });
      if (url.pathname === "/" && request.method === "GET") return response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(PAGE);
      if (url.pathname === "/api/products" && request.method === "GET") {
        const q = url.searchParams.get("q");
        return send(200, q === null ? products() : search(products(), q));
      }
      if (url.pathname === "/api/products" && request.method === "POST") {
        const invalid = validProduct(body);
        if (invalid !== undefined) return send(400, { error: invalid });
        const result = db.prepare("INSERT INTO products (name, price) VALUES (?, ?)").run(body.name.trim(), body.price);
        return send(201, { id: Number(result.lastInsertRowid), name: body.name.trim(), price: body.price });
      }
      const cart = /^\/api\/carts\/([A-Za-z0-9-]{1,64})(\/lines|\/checkout)?$/.exec(url.pathname);
      if (cart !== null) {
        const [, id, part] = cart;
        if (part === undefined && request.method === "GET") return send(200, cartOf(id));
        if (part === "/lines" && request.method === "POST") {
          if (!products().some((p) => p.id === body.productId)) return send(404, { error: "no such product" });
          if (!Number.isInteger(body.quantity) || body.quantity < 1 || body.quantity > 99) return send(400, { error: "quantity must be from 1 to 99" });
          db.prepare("INSERT INTO lines (cart, product_id, quantity) VALUES (?, ?, ?) ON CONFLICT (cart, product_id) DO UPDATE SET quantity = excluded.quantity").run(id, body.productId, body.quantity);
          return send(201, cartOf(id));
        }
        if (part === "/checkout" && request.method === "POST") {
          const { total: amount } = cartOf(id);
          if (amount === 0) return send(400, { error: "the cart is empty" });
          let charged;
          try {
            charged = await fetch(`${paymentsUrl}/charges`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ amount, card: body.card }), signal: AbortSignal.timeout(5_000) });
          } catch {
            return send(502, { error: "payments are not answering; nothing was charged" });
          }
          if (charged.status === 402) return send(402, { error: "the card was declined" });
          if (!charged.ok) return send(502, { error: "payments failed; nothing was charged" });
          const charge = await charged.json();
          const order = db.prepare("INSERT INTO orders (cart, amount, charge) VALUES (?, ?, ?)").run(id, amount, charge.id);
          db.prepare("DELETE FROM lines WHERE cart = ?").run(id);
          return send(201, { orderId: Number(order.lastInsertRowid), amount, amountText: formatYen(amount) });
        }
      }
      return send(404, { error: "not found" });
    } catch (error) {
      return send(500, { error: error instanceof Error ? error.message : String(error) });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const seed = process.env.SEED_FILE === undefined ? undefined : JSON.parse(readFileSync(process.env.SEED_FILE, "utf8"));
  createApp({ database: process.env.DATABASE_FILE ?? ":memory:", seed }).listen(Number(process.env.PORT ?? "3000"), "127.0.0.1");
}
