import { ScheduleAlreadyRunning, ScheduleNotFoundError, type Client } from "@temporalio/client";
import { controlQueueOf } from "./names.ts";
import { SCHEDULED_TASKS } from "./notices.ts";

/** Agent カスタムリソースの schedules の一つ。コントローラが ConfigMap に集め、dispatcher が Temporal の Schedule にそろえる。 */
export interface AgentSchedule {
  readonly role: string;
  readonly name: string;
  /** cron の式。UTC で読む。 */
  readonly cron: string;
  /** 回ごとに頼む仕事の種類。依頼の文は notices.ts の SCHEDULED_TASKS が決める。 */
  readonly task: string;
  /** 依頼を書く session。省けば役割の会話。 */
  readonly sessionId?: string;
}

const PREFIX = "agent:";
const scheduleIdOf = (name: string) => `${PREFIX}${name}`;

function actionOf(schedule: AgentSchedule) {
  return {
    type: "startWorkflow" as const,
    workflowType: "scheduledWorkflow",
    taskQueue: controlQueueOf(schedule.role),
    args: [{ schedule: schedule.name, sessionId: schedule.sessionId ?? schedule.role, task: schedule.task }],
  };
}

/**
 * 役割の namespace の Schedule を、Agent に書いた schedules にそろえる。無いものは作り、変わったものは直し、Agent から消えた
 * ものは消す。formica が作った Schedule だけを触り、運用者がほかに作った Schedule には触らない。
 */
export async function reconcileSchedules(
  client: Client,
  role: string,
  desired: readonly AgentSchedule[],
): Promise<{ created: string[]; updated: string[]; deleted: string[]; failed?: { readonly id: string; readonly error: string }[] }> {
  // 種類の分からない定期実行は作らない。前の版の content だけの Agent が etcd に残っていても、空の依頼を書き続けない。
  const mine = desired.filter((s) => s.role === role && Object.hasOwn(SCHEDULED_TASKS, s.task ?? ""));
  const existing = new Set<string>();
  for await (const s of client.schedule.list()) if (s.scheduleId.startsWith(PREFIX)) existing.add(s.scheduleId);
  const created: string[] = [];
  const updated: string[] = [];
  const deleted: string[] = [];
  const failed: { id: string; error: string }[] = [];
  // 一つの Schedule が作れなくても、ほかの Schedule はそろえ続ける。cron の書き損じが一つあるだけで、あとに続く定期実行が
  // 作られず、消すべきものも残る。
  for (const schedule of mine) {
    const id = scheduleIdOf(schedule.name);
    try {
      if (!existing.has(id)) {
        // 前の回がまだ動いていれば、次の回は飛ばす。cron は Temporal が calendar に直すので、比べるために memo にも残す。
        // Schedule の一覧は検索の索引から読むので、作ったばかりの Schedule が一覧に出ないことがある。すでにあると断られたら、
        // あるものとして中身を比べる。
        const made = await client.schedule
          .create({ scheduleId: id, spec: { cronExpressions: [schedule.cron] }, action: actionOf(schedule), policies: { overlap: "SKIP" }, memo: { cron: schedule.cron } })
          .then(
            () => true,
            (error: unknown) => {
              if (error instanceof ScheduleAlreadyRunning) return false;
              throw error;
            },
          );
        if (made) {
          created.push(id);
          continue;
        }
      }
      const handle = client.schedule.getHandle(id);
      const described = await handle.describe();
      const cron = (described.memo as { cron?: string } | undefined)?.cron;
      const action = described.action as { args?: unknown[] };
      if (cron === schedule.cron && JSON.stringify(action.args) === JSON.stringify(actionOf(schedule).args)) continue;
      // memo は update で変えられないので、作り直す。新しい式で作れなければ、前の式で作り直して、動いていた定期実行を失わない。
      await handle.delete();
      try {
        await client.schedule.create({ scheduleId: id, spec: { cronExpressions: [schedule.cron] }, action: actionOf(schedule), policies: { overlap: "SKIP" }, memo: { cron: schedule.cron } });
      } catch (error) {
        if (cron !== undefined) await client.schedule.create({ scheduleId: id, spec: { cronExpressions: [cron] }, action: described.action, policies: { overlap: "SKIP" }, memo: { cron } });
        throw error;
      }
      updated.push(id);
    } catch (error) {
      failed.push({ id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  const wanted = new Set(mine.map((s) => scheduleIdOf(s.name)));
  for (const id of existing) {
    if (wanted.has(id)) continue;
    // 一覧に残っていても、消したばかりの Schedule はもう無いことがある。
    const gone = await client.schedule
      .getHandle(id)
      .delete()
      .then(
        () => true,
        (error: unknown) => {
          if (error instanceof ScheduleNotFoundError) return false;
          throw error;
        },
      );
    if (gone) deleted.push(id);
  }
  return { created, updated, deleted, ...(failed.length === 0 ? {} : { failed }) };
}
