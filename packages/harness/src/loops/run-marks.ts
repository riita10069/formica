import { textOf, type ObjectStore } from "@formica/core";
import { MIGRATIONS } from "@formica/storage-postgres";
import type { RunnerReport } from "./scorer.ts";

/**
 * 評価の一回の置き場に置く印。流す Job は報告を書けずに終わるとき failed.json を置き、採点する Job は候補が予算を越えて使い
 * 続けたとき stop.json を置く。どちらも、片方が終わったことをもう片方に早く伝え、期限まで待ったり使い続けたりさせない。
 */

/** 流す Job が報告を書けずに終わったことを置く。採点する Job はこれを見て待つのをやめる。 */
export async function markRunFailed(run: ObjectStore, error: unknown): Promise<void> {
  await run.put("failed.json", JSON.stringify({ at: Date.now(), reason: String(error).slice(0, 500) })).catch(() => undefined);
}

/**
 * 採点する Job が流す Job の報告を一度読む。流す Job が失敗の印を置いていれば投げる。使いすぎを数えて理由が返れば、止める印を
 * 置いて投げる。まだ報告が無ければ undefined を返す。
 */
export async function readRunReport(run: ObjectStore, overspent: () => Promise<string | undefined>): Promise<RunnerReport | undefined> {
  const failed = textOf(await run.get("failed.json"));
  if (failed !== undefined) throw new Error(`the run failed: ${failed.slice(0, 500)}`);
  const over = await overspent();
  if (over !== undefined) {
    await run.put("stop.json", JSON.stringify({ at: Date.now(), reason: over }));
    throw new Error(over);
  }
  const text = textOf(await run.get("report.json"));
  return text === undefined ? undefined : (JSON.parse(text) as RunnerReport);
}

/** 止める印が置かれたら stop を呼ぶ見張り。返す関数で見張りをやめる。 */
export function watchStopMark(run: ObjectStore, stop: () => void, intervalMs = 30_000): () => void {
  const timer = setInterval(() => {
    void run
      .get("stop.json")
      .then((mark) => {
        if (mark !== undefined) stop();
      })
      .catch(() => undefined);
  }, intervalMs);
  return () => clearInterval(timer);
}

/**
 * 評価の schema の migration の版が、この harness の版と合うかを確かめる。評価の schema は採点する Job が固定層の evaluator の
 * イメージで作るので、harness に migration を足して evaluator を作り直していないと合わない。合わなければ理由の分かる形で投げる。
 */
export async function checkSchemaVersion(client: { query<R>(sql: string): Promise<{ rows: R[] }> }, schema: string): Promise<void> {
  const made = await client.query<{ version: number | null }>(`SELECT max(version) AS version FROM "${schema}".schema_migrations`);
  const expected = MIGRATIONS.at(-1)?.version ?? 0;
  if (Number(made.rows[0]?.version ?? 0) !== expected) {
    throw new Error(`The evaluation schema is at migration ${String(made.rows[0]?.version)}, but this harness expects ${expected}; build the evaluator image from the same commit as the harness`);
  }
}

/**
 * 採点が済んだ一回の置き場を消す。あとで流れる Meta の候補が今の版の成果を写して自分の点にできないよう、作業ツリーの bundle も
 * 報告も消す。止める印だけは残す。消すと、まだ動いている候補を止める見張りが印を見られず、報告のあとも使い続けさせてしまう。
 */
export async function clearRun(run: ObjectStore): Promise<void> {
  if (run.remove === undefined) throw new Error("this store cannot remove the run's objects");
  for (const key of await run.list("")) if (key !== "stop.json") await run.remove(key);
}

/** 採点する Job が流す Job の報告を受け取ったために置いた止める印の理由。 */
export const REPORTED = "the run reported";

/** 止める印の理由。印が無いか読めなければ undefined。 */
export async function stopReason(run: ObjectStore): Promise<string | undefined> {
  const text = textOf(await run.get("stop.json").catch(() => undefined));
  if (text === undefined) return undefined;
  try {
    return (JSON.parse(text) as { reason?: string }).reason;
  } catch {
    return undefined;
  }
}

/** 予算の何倍を越えたら候補を止めるか。採用条件の Rego が拒む倍率と同じにする。 */
export const OVERSPEND_FACTOR = 1.25;

/**
 * 採点する Job が待つあいだに、Meta の候補が使ったお金を見張る。候補の手が届かない Bedrock の記録を、評価の印の時刻から今まで
 * 数え、予算の OVERSPEND_FACTOR 倍を越えたら止める理由を返す。記録を読むのは everyMs に一度だけにする。予算の無い評価と、印の
 * 無い評価は見張らない。
 */
export function spendWatch(options: {
  readonly budget: number;
  readonly markedAt: () => Promise<number | undefined>;
  readonly spent: (from: number, to: number) => Promise<number>;
  readonly now?: () => number;
  readonly everyMs?: number;
}): () => Promise<string | undefined> {
  const now = options.now ?? Date.now;
  let checkedAt: number | undefined;
  return async () => {
    if (!(options.budget > 0)) return undefined;
    if (checkedAt !== undefined && now() - checkedAt < (options.everyMs ?? 5 * 60_000)) return undefined;
    checkedAt = now();
    const from = await options.markedAt();
    if (from === undefined) return undefined;
    const spent = await options.spent(from, now());
    return spent > options.budget * OVERSPEND_FACTOR ? `the candidate spent ${spent.toFixed(2)} USD, over ${OVERSPEND_FACTOR} times its budget of ${options.budget} USD` : undefined;
  };
}
