import type { Context } from "@earendil-works/chord/context";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { defineDoc, defineExtension, defineTask, defineTool, type Harness } from "@earendil-works/pi-durable";
import { int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { isStopped, type FixedLayerRules } from "@formica/core";
import { createCompressor, openMemory, type Store } from "pi-optchat/core";
import { optchat } from "pi-optchat/durable";
import { withRetries } from "../phases.ts";
import { PENDING_TTL_MS, type PendingRequests } from "../secretary-store.ts";
import { SessionHaltedError, type RoleRuntime } from "../worker.ts";
import { asSession, openRole, type RoleDeps } from "./common.ts";

/**
 * secretary の役割。一人の人と終わらない一つの会話を続け、雑務を引き受ける。会話の記憶は OptChat の要約の木で、毎回の呼び出しは
 * その見え方と直前のやりとりから始まる。予定の時刻が来ると自分で起き、formica の開発の役割には triage を通して Issue で頼む。
 * docs/secretary.md。
 */

/** 人ごとの session の名前の頭。後ろは GitHub の login。 */
export const SECRETARY_PREFIX = "secretary:";
export const secretarySession = (login: string): string => `${SECRETARY_PREFIX}${login}`;
export const loginOfSecretary = (sessionId: string): string | undefined => (sessionId.startsWith(SECRETARY_PREFIX) ? sessionId.slice(SECRETARY_PREFIX.length) : undefined);
/** 今の固定層の secretary.people にその login があるか。固定層は動いている間にも替わるので、何かをする前に毎回確かめる。 */
export const isSecretaryPerson = (rules: FixedLayerRules, login: string): boolean => (rules.secretary?.people ?? []).some((p) => p.github === login);

/** 一人が持てる有効な予定の数の既定。固定層の secretary.maxSchedules で替える。 */
export const DEFAULT_MAX_SCHEDULES = 30;
const MINUTE = 60_000;
const EVERY = { daily: 24 * 60 * MINUTE, weekly: 7 * 24 * 60 * MINUTE } as const;

type Schedule = { readonly at: number; readonly every?: keyof typeof EVERY; readonly text: string; readonly created: number };
type ReminderInput = { readonly text: string; readonly at: number; readonly every?: keyof typeof EVERY };
type ReminderState = { phase: "wait"; at: number } | { phase: "fire"; at: number };

/** 予定。キーは予定の task の ID。 */
export const SecretaryDoc = defineDoc<{ schedules: Record<string, Schedule> }>({
  kind: "formica.secretary",
  version: 1,
  scope: "session",
  initial: () => ({ schedules: {} }),
  checkpointWhen: (_v, _o, info) => info.deltasSinceBase >= 16,
});

export interface SecretaryDeps extends RoleDeps {
  /** その人の OptChat の記憶の置き場。本番は PostgreSQL の secretary_* の表。 */
  readonly secretaryMemory: (sessionId: string) => Store;
  /** ask_formica が置く、話す人の確かめを待つ頼み。本番は PostgreSQL の secretary_pending の表。 */
  readonly secretaryPending: PendingRequests;
}

const text = (value: string) => [{ type: "text" as const, text: value }];

/** 次に予定が来る時刻。繰り返す予定は、過ぎた回を飛ばして now より後の最初の回にする。 */
export function nextOccurrence(at: number, every: keyof typeof EVERY | undefined, now: number): number | undefined {
  if (every === undefined) return at > now ? at : undefined;
  if (at > now) return at;
  const step = EVERY[every];
  return at + Math.ceil((now - at + 1) / step) * step;
}

/** ISO 8601 の時刻を読む。時差の無い時刻は、どこの時刻か分からないので断る。 */
export function parseWhen(when: string): number | string {
  if (!/(Z|[+-]\d{2}:?\d{2})$/.test(when.trim())) return `${when} has no time zone; write it as ISO 8601 with Z or an offset such as +09:00.`;
  const at = Date.parse(when);
  return Number.isNaN(at) ? `${when} is not an ISO 8601 time.` : at;
}

export function secretaryRole(deps: SecretaryDeps): RoleRuntime {
  return {
    role: "secretary",
    async open(session, context: Context) {
      const login = loginOfSecretary(session.sessionId);
      // 固定層に名前の無い人の session は開かない。gateway が届けないので来ないはずだが、来ても記憶に触れさせない。固定層から
      // 外された人の session も、予定の眠りが来ると配られる。停止スイッチと同じく投げ、Temporal は間を最大 5 分まで延ばしながら
      // 試し直す。固定層に戻せば続きから開く。docs/secretary.md。
      if (login === undefined || !isSecretaryPerson(deps.rules(), login)) throw new SessionHaltedError(session.sessionId, "the fixed layer does not let this person talk to the secretary");
      const removed = () => !isSecretaryPerson(deps.rules(), login);
      const small = deps.smallModel ?? deps.model;
      const compress = createCompressor({
        model: () => {
          const model = deps.models.getModel(small.provider, small.modelId);
          if (model === undefined) throw new Error(`The model ${small.provider}/${small.modelId} is not available for the secretary's summaries`);
          return { model, stream: deps.models.streamSimple.bind(deps.models) };
        },
        retryable: isRetryableAssistantError,
      });
      const memory = await openMemory(deps.secretaryMemory(session.sessionId), compress, { warn: (message) => deps.log?.("secretary memory", { sessionId: session.sessionId, message }) });
      const now = () => (deps.now ?? Date.now)();
      const memoryExtension = optchat({
        memory,
        search: true,
        afterView: () => `Now: ${new Date(now()).toISOString()}. You are talking with ${login}.`,
      });
      const harnessRef: { current?: Harness } = {};

      const Reminder = withRetries(
        defineTask<ReminderInput, ReminderState, null>({
          name: "formica.secretary-reminder",
          version: 1,
          initial: (input) => ({ phase: "wait", at: input.at }),
          phases: {
            wait: async (task, runtime, ctx) => {
              if (task.state.checkpoint.phase !== "wait") return;
              const at = task.state.checkpoint.at;
              await runtime.sleepUntil(at, { phase: "fire", at }, ctx);
            },
            fire: async (task, runtime, ctx) => {
              if (task.state.checkpoint.phase !== "fire") return;
              const at = task.state.checkpoint.at;
              const input = task.input;
              const next = input.every === undefined ? undefined : nextOccurrence(at, input.every, runtime.now());
              // 止めている間の予定は会話に入れず、次の回を待つ。一度きりの予定は、止めた間に来たら知らせずに終える。固定層から
              // 外された人の予定も会話に入れない。
              const stopped = isStopped(deps.rules(), "secretary") || removed();
              const root = await runtime.conversation(runtime.conversationId, ctx);
              await runtime.commit(async (tx) => {
                if (!stopped) {
                  await root?.submit(tx, { type: "input", content: `[Schedule] It is ${new Date(at).toISOString()}. Do what this schedule asks, then tell ${login} briefly: ${input.text}`, requestId: `schedule:${task.id}:${at}` });
                }
                const doc = await tx.doc(SecretaryDoc);
                if (next === undefined) {
                  delete doc.schedules[String(task.id)];
                  return { status: "terminal" as const, outcome: { status: "completed" as const, result: null } };
                }
                const current = doc.schedules[String(task.id)];
                if (current !== undefined) doc.schedules[String(task.id)] = { ...current, at: next };
                return { status: "running" as const, checkpoint: { phase: "wait" as const, at: next } };
              }, ctx);
            },
          },
          abort: async (task, runtime, ctx) =>
            runtime.commit(async (tx) => {
              delete (await tx.doc(SecretaryDoc)).schedules[String(task.id)];
              return { status: "terminal", outcome: { status: "aborted" } };
            }, ctx),
        }),
        {
          // 一回の知らせに失敗しても、繰り返す予定はその回だけを諦めて次の回を待つ。
          giveUp: async (task, runtime, _error, ctx) => {
            const input = task.input;
            const next = input.every === undefined ? undefined : nextOccurrence(task.state.checkpoint.at, input.every, runtime.now());
            await runtime.commit(async (tx) => {
              const doc = await tx.doc(SecretaryDoc);
              if (next === undefined) {
                delete doc.schedules[String(task.id)];
                return { status: "terminal" as const, outcome: { status: "failed" as const, error: { message: "the reminder could not be delivered" } } };
              }
              // list_schedules が次の回を見せるよう、fire と同じく時刻を進める。
              const current = doc.schedules[String(task.id)];
              if (current !== undefined) doc.schedules[String(task.id)] = { ...current, at: next };
              return { status: "running" as const, checkpoint: { phase: "wait" as const, at: next } };
            }, ctx);
          },
          ...(deps.log === undefined ? {} : { log: deps.log }),
        },
      );

      const schedule = defineTool({
        name: "schedule",
        description:
          "Schedule something for later: at that time you are woken with a [Schedule] message and do what it says, such as reminding the person or checking something. when is ISO 8601 with a time zone. every repeats it daily or weekly.",
        parameters: obj({ when: str({ minLength: 1, maxLength: 64 }), text: str({ minLength: 1, maxLength: 2000 }), every: opt(oneOf(["daily", "weekly"] as const)) }),
        executionMode: "sequential",
        execute: async (args, api, ctx) => {
          if (removed()) return { output: text(`${login} is no longer someone the fixed layer lets talk to the secretary.`), isError: true };
          const at = parseWhen(args.when);
          if (typeof at === "string") return { output: text(at), isError: true };
          if (args.every === undefined && at <= api.now()) return { output: text(`${args.when} is in the past.`), isError: true };
          const limit = deps.rules().secretary?.maxSchedules ?? DEFAULT_MAX_SCHEDULES;
          const doc = await api.snapshot(SecretaryDoc, ctx);
          if (Object.keys(doc?.schedules ?? {}).length >= limit) return { output: text(`${login} already has ${limit} schedules, the most the fixed layer allows; cancel one first.`), isError: true };
          const first = nextOccurrence(at, args.every, api.now())!;
          const input: ReminderInput = { text: args.text, at: first, ...(args.every === undefined ? {} : { every: args.every }) };
          const id = await api.commit(async (tx) => {
            const created = await tx.createTask(Reminder, input, { ownership: { kind: "conversation" }, background: true });
            (await tx.doc(SecretaryDoc)).schedules[String(created)] = { at: first, text: args.text, created: api.now(), ...(args.every === undefined ? {} : { every: args.every }) };
            return created;
          }, ctx);
          return { output: text(`Scheduled ${String(id)} for ${new Date(first).toISOString()}${args.every === undefined ? "" : `, then ${args.every}`}.`) };
        },
      });
      const listSchedules = defineTool({
        name: "list_schedules",
        description: "List the schedules that are still due, with their IDs.",
        parameters: obj({}),
        replay: "safe",
        execute: async (_args, api, ctx) => {
          const entries = Object.entries((await api.snapshot(SecretaryDoc, ctx))?.schedules ?? {}).sort(([, a], [, b]) => a.at - b.at);
          return { output: text(entries.map(([id, s]) => `${id}: ${new Date(s.at).toISOString()}${s.every === undefined ? "" : ` (${s.every})`} ${s.text}`).join("\n") || "No schedules.") };
        },
      });
      const cancelSchedule = defineTool({
        name: "cancel_schedule",
        description: "Cancel a schedule by the ID list_schedules gives.",
        parameters: obj({ id: int({ minimum: 1 }) }),
        execute: async (args, api, ctx) => {
          if ((await api.snapshot(SecretaryDoc, ctx))?.schedules[String(args.id)] === undefined) return { output: text(`There is no schedule ${args.id}.`), isError: true };
          const harness = harnessRef.current;
          if (harness === undefined) return { output: text("The secretary is still opening; try again."), isError: true };
          await harness.abortTask(args.id as never, ctx);
          return { output: text(`Cancelled ${args.id}.`) };
        },
      });
      const askFormica = defineTool({
        name: "ask_formica",
        description:
          "Ask formica's development team to build, fix or investigate something in a product repository, on behalf of the person you are talking with. This only prepares the request and gives you a code: it is sent only when the person themselves types yes and the code. Triage reads it and opens an issue in their name when they are trusted; you hear back with a [formica] message.",
        parameters: obj({ repo: str({ minLength: 3, maxLength: 140 }), request: str({ minLength: 1, maxLength: 4000 }) }),
        executionMode: "sequential",
        execute: async (args, api) => {
          if (removed()) return { output: text(`${login} is no longer someone the fixed layer lets talk to the secretary.`), isError: true };
          if (!deps.rules().allowlist.repos.includes(args.repo)) return { output: text(`${args.repo} is not one of formica's repositories: ${deps.rules().allowlist.repos.join(", ")}.`), isError: true };
          // ここでは送らない。モデルは Web のページや予定の文に書かれた指示にも動かされうるので、その人の名で頼みを出すのは、
          // その人が話す場所に自分で打った yes <code> を受けた入口だけにする。
          const code = await deps.secretaryPending.add(session.sessionId, args.repo, args.request);
          return {
            output: text(
              `Not sent yet. Show ${login} the repository and the request word for word, and ask them to type exactly "yes ${code}" if they want it sent. Only their own message can send it; you cannot. The code expires at ${new Date(api.now() + PENDING_TTL_MS).toISOString()}; after that, do not offer it again: call ask_formica again for a new code.`,
            ),
          };
        },
      });

      const opened = await openRole(
        session,
        deps,
        {
          role: "secretary",
          loop: "secretary",
          defaultMode: "light",
          tasks: [Reminder],
          extensions: [memoryExtension.extension, defineExtension({ name: "formica.secretary", tools: [schedule, listSchedules, cancelSchedule, askFormica] })],
          // OptChat の要約が Pi Durable の compaction の代わりになる。
          compaction: false,
          attach: (harness, ctx) => {
            harnessRef.current = harness;
            return memoryExtension.attach(harness, ctx);
          },
          maxTurns: 60,
        },
        context,
      );
      return asSession(opened, {
        close: async (ctx) => {
          opened.detach?.();
          await memory.close();
          await opened.close(ctx);
        },
        forget: async () => {
          opened.detach?.();
          await memory.close();
          await opened.forget();
        },
      });
    },
  };
}
