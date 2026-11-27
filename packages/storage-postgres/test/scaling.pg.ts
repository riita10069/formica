import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from "vitest";
import { createPool, LeaseManager, migrate, PostgresSessionDirectory, ScalingStore } from "../src/index.ts";

const pool = createPool({ connectionString: inject("pgUrl") });
const schema = "formica_scaling_test";
const scaling = new ScalingStore(pool, schema);
const directory = new PostgresSessionDirectory(pool, schema);
const leases = new LeaseManager({ pool, schema, ttlMs: 60_000 });
const MODEL = "global.anthropic.claude-opus-5-5";

beforeAll(async () => {
  const client = await pool.connect();
  try {
    await migrate(client, schema);
  } finally {
    client.release();
  }
});
afterAll(() => pool.end());
beforeEach(async () => {
  for (const table of ["worker_status", "role_models", "llm_calls", "scaling_limits", "scaling_grants", "leases", "mailbox", "sessions"]) await pool.query(`DELETE FROM ${schema}.${table}`);
});

const limits = (over: Record<string, unknown> = {}) => ({ models: { [MODEL]: { tpm: 100_000, concurrency: 4 } }, sandboxes: 100, connectionShare: 1, tpmPerSession: 1_000, headroom: 1, ...over });

/** 仕事のある session を n 個置く。 */
async function work(role: string, n: number): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const id = `${role}-${randomUUID()}`;
    await directory.create({ sessionId: id, role: role as never });
    await directory.setWake(id, { active: true });
    ids.push(id);
  }
  return ids;
}

describe("desired replicas", () => {
  it("asks for as many pods as the sessions with work need, and for none when there is no work", async () => {
    await scaling.publish(limits());
    expect(await scaling.desiredReplicas("builder", 4, 20, true)).toBe(0);
    await work("builder", 9);
    expect(await scaling.desiredReplicas("builder", 4, 20, true)).toBe(3);
  });

  it("keeps scaling rows from claiming the future or huge numbers, so one role cannot hold back the others for good", async () => {
    await pool.query(`INSERT INTO ${schema}.llm_calls (model, role, holder, started_at, reserved) VALUES ($1, 'builder', 'x', '2100-01-01', 2000000000)`, [MODEL]);
    await pool.query(`INSERT INTO ${schema}.worker_status (holder, role, capacity, running, sandboxes, tools, updated_at) VALUES ('x', 'builder', 1, 0, 1000000, 0, '2100-01-01')`);
    const call = (await pool.query<{ future: boolean; reserved: number }>(`SELECT started_at > clock_timestamp() AS future, reserved FROM ${schema}.llm_calls`)).rows[0]!;
    expect(call).toEqual({ future: false, reserved: 1_000_000 });
    const status = (await pool.query<{ future: boolean; sandboxes: number }>(`SELECT updated_at > clock_timestamp() AS future, sandboxes FROM ${schema}.worker_status`)).rows[0]!;
    expect(status).toEqual({ future: false, sandboxes: 1000 });
  });

  it("does not count the sessions the dispatcher parked, whose workflow will not drive them, so they keep no pod awake", async () => {
    await scaling.publish(limits());
    const [stopped] = await work("pm", 1);
    expect(await scaling.desiredReplicas("pm", 4, 20, false)).toBe(1);
    await directory.park(stopped!, true);
    expect(await scaling.desiredReplicas("pm", 4, 20, false)).toBe(0);
    expect(await directory.claimable("pm", 10, [], "all")).toEqual([]);
    expect(await directory.parked("pm", 10)).toEqual([stopped]);
    await directory.park(stopped!, false);
    expect(await scaling.desiredReplicas("pm", 4, 20, false)).toBe(1);
  });

  it("keeps the pods whose sessions are running, so it never scales down work in progress", async () => {
    await scaling.publish(limits());
    const ids = await work("builder", 2);
    for (const id of ids) await leases.acquire(id, "pod-a");
    // 動いている session は lease を持ち、仕事の知らせが消えても Pod の数に数える。
    for (const id of ids) await directory.setWake(id, { active: false });
    expect(await scaling.desiredReplicas("builder", 1, 20, true)).toBe(2);
  });

  it("keeps every pod that runs a session even when one pod could hold them all", async () => {
    await scaling.publish(limits());
    const ids = await work("builder", 4);
    // 同時数が 8 の役割で、四つの Pod が一つずつ session を動かしている。
    for (const [i, id] of ids.entries()) await leases.acquire(id, `pod-${i}`);
    expect(await scaling.desiredReplicas("builder", 8, 20, true)).toBe(4);
  });

  it("does not grow past the Bedrock TPM quota the role's pods would use", async () => {
    // 一つの Pod は一分に 30,000 token を使う。builder の分は quota の 200,000 の半分の 100,000 で、増やせるのは三つまで。
    await scaling.publish(limits({ models: { [MODEL]: { tpm: 200_000, concurrency: 4 } }, tpmPerSession: 30_000 }));
    await scaling.report({ holder: "pod-0", role: "builder", model: MODEL, capacity: 1, running: 0, sandboxes: 0, tools: 0 });
    await scaling.leave("pod-0");
    await work("builder", 10);
    expect(await scaling.desiredReplicas("builder", 1, 20, true)).toBe(3);
    // 同じ側のほかの役割が同じモデルの quota を使っていれば、その分だけ少なくする。planner と pm はどちらも builder でない側。
    await scaling.report({ holder: "pod-1", role: "planner", model: MODEL, capacity: 1, running: 0, sandboxes: 0, tools: 0 });
    await scaling.leave("pod-1");
    await work("planner", 10);
    expect(await scaling.desiredReplicas("planner", 1, 20, false)).toBe(3);
    await pool.query(`INSERT INTO ${schema}.llm_calls (model, role, holder, reserved, used) VALUES ($1, 'pm', 'pm-pod', 40000, 40000)`, [MODEL]);
    expect(await scaling.desiredReplicas("planner", 1, 20, false)).toBe(2);
    // builder の側の呼び出しは、builder でない側の上限を減らさない。builder の利用者が偽の行を足しても、ほかの役割は縮まない。
    await pool.query(`INSERT INTO ${schema}.llm_calls (model, role, holder, reserved, used) VALUES ($1, 'builder', 'forged', 1000000, 1000000)`, [MODEL]);
    expect(await scaling.desiredReplicas("planner", 1, 20, false)).toBe(2);
  });

  it("does not grow past the sandboxes the fixed layer allows, but keeps the pods already running", async () => {
    await scaling.publish(limits({ sandboxes: 4 }));
    await scaling.report({ holder: "pod-a", role: "builder", model: MODEL, capacity: 2, running: 2, sandboxes: 2, tools: 1 });
    await scaling.report({ holder: "pod-b", role: "builder", model: MODEL, capacity: 2, running: 2, sandboxes: 2, tools: 0 });
    await work("builder", 10);
    // sandbox はもう四つ使われている。Pod は増やさず、動いている二つは保つ。
    expect(await scaling.desiredReplicas("builder", 2, 20, true)).toBe(2);
    // sandbox を使わない役割は、この上限を受けない。
    await work("pm", 4);
    expect(await scaling.desiredReplicas("pm", 2, 20, false)).toBe(2);
  });

  it("does not let forged worker rows of a role lift its pods past the limits as if they were running pods", async () => {
    // builder の側の sandbox は 8 で、Pod ごとに二つ使うので四つまで。
    await scaling.publish(limits({ sandboxes: 16 }));
    await work("builder", 20);
    expect(await scaling.desiredReplicas("builder", 2, 20, true)).toBe(4);
    // builder の利用者は builder の名の行を自由に足せる。本物の Pod は許した四つを越えないので、行の数は下限に使わない。
    for (let i = 0; i < 10; i++) await pool.query(`INSERT INTO ${schema}.worker_status (holder, role, capacity, running, sandboxes, tools) VALUES ($1, 'builder', 2, 0, 0, 0)`, [`forged-${i}`]);
    expect(await scaling.desiredReplicas("builder", 2, 20, true)).toBe(4);
  });

  it("counts the sandboxes and connections another role was already given, so roles asked one by one stay within the shared limits together", async () => {
    // sandbox の 16 のうち、builder でない側の分は 8。
    await scaling.publish(limits({ sandboxes: 16 }));
    await work("judge", 10);
    await work("meta", 10);
    // KEDA は役割ごとに別々に聞く。先に聞いた judge が八つの sandbox を Pod 四つ分として取り、meta には残らない。
    expect(await scaling.desiredReplicas("judge", 2, 20, true)).toBe(4);
    expect(await scaling.desiredReplicas("meta", 2, 20, true)).toBe(0);
    // judge の Pod がまだ立ち上がっていなくても、許された分は取り置いたまま。もう一度聞いても同じ数を返す。
    expect(await scaling.desiredReplicas("judge", 2, 20, true)).toBe(4);
    // builder は自分の側の 8 を使い、builder の偽の sandbox の行はほかの側を減らさない。
    await work("builder", 10);
    await pool.query(`INSERT INTO ${schema}.worker_status (holder, role, capacity, running, sandboxes, tools) VALUES ('forged', 'builder', 1, 0, 1000, 0)`);
    expect(await scaling.desiredReplicas("judge", 2, 20, true)).toBe(4);
    const max = Number((await pool.query<{ setting: string }>("SELECT setting FROM pg_settings WHERE name = 'max_connections'")).rows[0]!.setting);
    const now = Number((await pool.query<{ n: string }>("SELECT count(*) AS n FROM pg_stat_activity")).rows[0]!.n);
    // 接続の残りは Pod 三つ分。sandbox を使わない pm が三つ取れば、planner には残らない。
    await pool.query(`DELETE FROM ${schema}.scaling_grants`);
    await scaling.publish(limits({ connectionShare: (now + 65) / max }));
    await work("pm", 10);
    await work("planner", 10);
    expect(await scaling.desiredReplicas("pm", 1, 20, false)).toBe(3);
    expect(await scaling.desiredReplicas("planner", 1, 20, false)).toBe(0);
    // 接続は builder の側とほかの役割の側で分けず、またいで数える。builder が先に三つ取れば、judge には残らない。
    await pool.query(`DELETE FROM ${schema}.scaling_grants`);
    const again = Number((await pool.query<{ n: string }>("SELECT count(*) AS n FROM pg_stat_activity")).rows[0]!.n);
    await scaling.publish(limits({ connectionShare: (again + 65) / max }));
    await work("judge", 10);
    // KEDA が builder に五つの Pod を許し、まだ立ち上がっていない。その取り置きの接続は、builder でない側の judge からも引く。
    await pool.query(`INSERT INTO ${schema}.scaling_grants (role, pods, capacity, connections, sandboxes, at) VALUES ('builder', 5, 1, 20, true, clock_timestamp())`);
    expect(await scaling.desiredReplicas("judge", 1, 20, false)).toBe(0);
  });

  it("migrates a schema even while another user of the database holds the old migration lock", async () => {
    const holder = await pool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(hashtextextended('formica-migrations:' || $1, 0))", [schema]);
      const client = await pool.connect();
      try {
        const done = await Promise.race([migrate(client, schema).then(() => "done"), new Promise((resolve) => setTimeout(() => resolve("blocked"), 5_000))]);
        expect(done).toBe("done");
      } finally {
        client.release();
      }
    } finally {
      await holder.query("SELECT pg_advisory_unlock_all()");
      holder.release();
    }
  });

  it("answers KEDA even while another user of the database holds the old scaling lock", async () => {
    await scaling.publish(limits());
    await work("pm", 2);
    const holder = await pool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(hashtextextended('formica-scaling', 0))");
      const answered = await Promise.race([scaling.desiredReplicas("pm", 1, 20, false), new Promise((resolve) => setTimeout(() => resolve("blocked"), 5_000))]);
      expect(answered).toBe(2);
    } finally {
      await holder.query("SELECT pg_advisory_unlock_all()");
      holder.release();
    }
  });

  it("does not grow past the Aurora connections the fixed layer leaves for formica", async () => {
    const max = Number((await pool.query<{ setting: string }>("SELECT setting FROM pg_settings WHERE name = 'max_connections'")).rows[0]!.setting);
    const now = Number((await pool.query<{ n: string }>("SELECT count(*) AS n FROM pg_stat_activity")).rows[0]!.n);
    // 残りの接続で開ける Pod は一つ分だけになるよう、割合を決める。
    await scaling.publish(limits({ connectionShare: (now + 25) / max }));
    await work("builder", 10);
    expect(await scaling.desiredReplicas("builder", 1, 20, false)).toBe(1);
  });
});

describe("LLM call window", () => {
  it("starts a call only while the model's TPM and concurrency allow, and counts the tokens a call really used", async () => {
    const limit = { tpm: 10_000, concurrency: 2 };
    const call = (estimate: number) => scaling.tryReserve({ model: MODEL, role: "builder", holder: "pod-a", estimate }, limit);
    const first = await call(4_000);
    const second = await call(4_000);
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    // 同時の呼び出しの数に届いた。
    expect(await call(100)).toBeUndefined();
    await scaling.finish(first!, 1_000);
    // 一つ終わり、使った token は見積もりより少なかった。直近の一分は 5,000 なので、4,000 は入り、6,000 は入らない。
    expect(await call(6_000)).toBeUndefined();
    expect(await call(4_000)).toBeDefined();
  });

  it("is not held up by another user of the database holding a lock on the model's name", async () => {
    // advisory lock の鍵は誰でも取れる。前の版の鍵を持ち続けられても、本番の呼び出しは待たずに確かめる。
    const holder = await pool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(hashtextextended('formica-llm:' || $1, 0))", [MODEL]);
      const reserved = await Promise.race([
        scaling.tryReserve({ model: MODEL, role: "pm", holder: "pod-a", estimate: 10 }, { tpm: 1_000_000, concurrency: 5 }),
        new Promise((resolve) => setTimeout(() => resolve("blocked"), 5_000)),
      ]);
      expect(reserved).not.toBe("blocked");
      expect(reserved).toBeDefined();
    } finally {
      await holder.query("SELECT pg_advisory_unlock_all()");
      holder.release();
    }
  });

  it("does not let the builder's calls fill the window of the other roles", async () => {
    // builder の利用者が終わらない呼び出しの行を同時の数だけ足しても、builder でない側の窓は空いたまま。
    for (let i = 0; i < 5; i++) await pool.query(`INSERT INTO ${schema}.llm_calls (model, role, holder, reserved) VALUES ($1, 'builder', 'forged', 1)`, [MODEL]);
    const limit = { tpm: 1_000_000, concurrency: 5 };
    expect(await scaling.tryReserve({ model: MODEL, role: "builder", holder: "pod-b", estimate: 10 }, limit)).toBeUndefined();
    expect(await scaling.tryReserve({ model: MODEL, role: "judge", holder: "pod-j", estimate: 10 }, limit)).toBeDefined();
  });

  it("lets many pods ask at once without going past the limit", async () => {
    const limit = { tpm: 1_000_000, concurrency: 5 };
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => scaling.tryReserve({ model: MODEL, role: "builder", holder: `pod-${i}`, estimate: 10 }, limit)));
    expect(results.filter((r) => r !== undefined)).toHaveLength(5);
  });
});
