import pg from "pg";

export interface PoolOptions {
  readonly connectionString: string;
  readonly max?: number;
}

type TypeParser = (value: string) => unknown;
const INT8_OID = 20;

/**
 * bigint の列を JavaScript の number で受け取る pool。Pi Durable の ID と seq は safe integer の範囲に収まり、
 * pg の既定の文字列のままでは比較と JSON の型が合わない。設定は pool ごとに持ち、プロセス全体の型の解釈は変えない。
 */
export function createPool(options: PoolOptions): pg.Pool {
  const getTypeParser = (oid: number, format?: "text" | "binary"): TypeParser => {
    if (oid === INT8_OID) return Number;
    const parser: TypeParser = pg.types.getTypeParser(oid, format ?? "text") as TypeParser;
    return parser;
  };
  return new pg.Pool({
    connectionString: options.connectionString,
    max: options.max ?? 10,
    types: { getTypeParser } as unknown as typeof pg.types,
  });
}
