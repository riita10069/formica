// 決済のサービスの twin。本物の決済には触れず、同じ API の形で答える。sandbox の中で rig の services として動く。
// カード番号の末尾で答えを決める。0000 は通り、0002 は断られ、0005 は答えずに待たせる。ほかは通る。
// GET /_twin/charges で、受けた請求を確かめられる。
import { createServer } from "node:http";

const charges = [];
createServer(async (request, response) => {
  const send = (status, body) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  if (request.url === "/healthz") return send(200, { ok: true });
  if (request.url === "/_twin/charges") return send(200, charges);
  if (request.url === "/charges" && request.method === "POST") {
    let raw = "";
    for await (const chunk of request) raw += chunk;
    const { amount, card } = JSON.parse(raw || "{}");
    if (!Number.isInteger(amount) || amount < 1) return send(400, { error: "amount must be a positive whole number" });
    const digits = String(card ?? "").replace(/\D/g, "");
    if (digits.endsWith("0005")) return; // 答えない。呼ぶ側の上限を確かめる。
    if (digits.endsWith("0002")) return send(402, { error: "declined" });
    const charge = { id: `ch_${charges.length + 1}`, amount, last4: digits.slice(-4) };
    charges.push(charge);
    return send(201, charge);
  }
  return send(404, { error: "not found" });
}).listen(Number(process.env.PAYMENTS_PORT ?? "4100"), "127.0.0.1");
