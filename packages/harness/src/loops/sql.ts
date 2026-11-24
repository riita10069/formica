/** schema の名前は設定から来るので、SQL に埋め込む前に識別子として確かめて引用する。 */
export function quoteSchema(name: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) throw new Error(`Invalid PostgreSQL schema name: ${name}`);
  return `"${name}"`;
}
