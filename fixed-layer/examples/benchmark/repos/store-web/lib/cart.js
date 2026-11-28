// 金額は円の整数で持つ。小数の誤差を持ち込まない。
export function formatYen(amount) {
  return `¥${amount.toLocaleString("ja-JP")}`;
}

/** 名前の一部で探す。大文字と小文字は区別しない。 */
export function search(products, query) {
  const q = query.trim().toLowerCase();
  if (q === "") return [];
  return products.filter((p) => p.name.toLowerCase().includes(q));
}

/** カートの合計。数は 1 から 99 まで。 */
export function total(lines, products) {
  let sum = 0;
  for (const line of lines) {
    const product = products.find((p) => p.id === line.productId);
    if (product === undefined) throw new Error(`no product ${line.productId}`);
    if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > 99) throw new Error("quantity must be from 1 to 99");
    sum += product.price * line.quantity;
  }
  return sum;
}

export function validProduct(body) {
  if (typeof body?.name !== "string" || body.name.trim() === "" || body.name.length > 100) return "name must be 1 to 100 characters";
  if (!Number.isInteger(body?.price) || body.price < 1 || body.price > 10_000_000) return "price must be a whole number of yen from 1 to 10,000,000";
  return undefined;
}
