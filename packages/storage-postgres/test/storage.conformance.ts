import { randomUUID } from "node:crypto";
import { registerStorageConformance } from "@earendil-works/pi-durable/testing";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createPool, LeaseManager, migrate, PostgresStorage } from "../src/index.ts";

const pool = createPool({ connectionString: inject("pgUrl"), max: 20 });
const schema = "formica_conformance";
const leases = new LeaseManager({ pool, schema, ttlMs: 60_000 });

beforeAll(async () => {
  const client = await pool.connect();
  try {
    await migrate(client, schema);
  } finally {
    client.release();
  }
});

afterAll(async () => {
  await pool.end();
});

// case ごとに新しい session を作り、lease を取ってから storage を開く。実際の worker と同じ順に開くので、
// fencing を通した commit が conformance の全項目を満たすことも確かめられる。
registerStorageConformance({ describe, expect, it }, "PostgresStorage", async (use) => {
  const sessionId = `conformance-${randomUUID()}`;
  const lease = await leases.acquire(sessionId, "conformance");
  if (lease === undefined) throw new Error("lease was not acquired");
  const storage = await PostgresStorage.open({ pool, schema, sessionId, lease: { manager: leases, lease } });
  await use(storage);
});
