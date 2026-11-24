import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { PostgresStorage } from "@formica/storage-postgres";
import type { Pool } from "pg";
import { quoteSchema } from "./sql.ts";

/**
 * 一つの session を、書かずに開いて読む。lease を取らずに開いた storage は commit を拒むので、動いている Pod の邪魔をしない。
 * 同じ会話や同じ task を何人もが見られるのも、この読み取り専用の開き方による。
 */
export async function readSession<T>(pool: Pool, schema: string, sessionId: string, read: (harness: Harness) => Promise<T>): Promise<T> {
  const storage = await PostgresStorage.open({ pool, schema, sessionId });
  const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry(), readOnly: true }, BACKGROUND_CONTEXT);
  try {
    return await read(harness);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
}

/** 一つの session のすべての会話が使ったお金。子の会話も入る。 */
export function sessionCost(pool: Pool, schema: string, sessionId: string): Promise<number> {
  return readSession(pool, schema, sessionId, async (harness) => {
    const usage = await harness.usage(BACKGROUND_CONTEXT);
    let sum = 0;
    for (const bucket of [usage.models, usage.tools]) for (const entry of Object.values(bucket)) sum += (entry as { cost?: { total?: number } }).cost?.total ?? 0;
    return sum;
  });
}

/** すべての session が使ったお金の合計。ベンチマークと再生で、同じ予算の中で比べるのに使う。 */
export async function totalCost(pool: Pool, schema: string): Promise<number> {
  const result = await pool.query<{ session_id: string }>(`SELECT session_id FROM ${quoteSchema(schema)}.sessions`);
  let total = 0;
  for (const { session_id } of result.rows) total += await sessionCost(pool, schema, session_id);
  return total;
}
