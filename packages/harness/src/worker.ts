import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Harness, Task, Wake } from "@earendil-works/pi-durable";
import type { Role } from "@formica/core";
import {
  LeaseManager,
  MAILBOX_CHANNEL,
  PostgresSessionDirectory,
  PostgresStorage,
  type Lease,
} from "@formica/storage-postgres";
import type { Pool, PoolClient } from "pg";
import { deliverMailbox, type MailboxHandlers } from "./mailbox.ts";
import { sessionCost } from "./loops/costs.ts";
import { createRemoteReplyTask, type RemoteReplyInput, type SessionServices } from "./remote.ts";
import { inSession } from "./session-scope.ts";

/** session を動かす activity から渡す、heartbeat とキャンセル。 */
export interface DriveHooks {
  heartbeat(details: Record<string, unknown>): void;
  readonly signal: AbortSignal;
}

/** 別の worker がまだ lease を持っている。Temporal が間を空けて試し直す。 */
export class SessionBusyError extends Error {
  constructor(sessionId: string) {
    super(`session ${sessionId} is held by another worker`);
    this.name = "SessionBusyError";
  }
}

/** 閉じて lease を手放した。Temporal は別の worker に配り直す。 */
export class SessionHandedOffError extends Error {
  constructor(sessionId: string, why: string) {
    super(`session ${sessionId} was handed off: ${why}`);
    this.name = "SessionHandedOffError";
  }
}

/** 固定層の停止スイッチが入っている。外すまで、Temporal が間を空けて試し直す。 */
export class SessionHaltedError extends Error {
  constructor(sessionId: string, why: string) {
    super(`session ${sessionId} is halted: ${why}`);
    this.name = "SessionHaltedError";
  }
}

/** worker が開いた一つの session。役割ごとの部品は role.open が組み立てる。 */
export interface OpenedSession {
  readonly harness: Harness;
  /** mailbox の依頼を入れる会話。 */
  conversationFor(context: Context): Promise<number>;
  /** 持ち主の task に止められたとき、会話と sandbox を止める。 */
  abort(reason: string, context: Context): Promise<void>;
  /** session を手放す前の後片付け。 */
  close?(context: Context): Promise<void>;
  /** lease を失って手放すときの後片付け。外の資源には触らず、この Pod の手元の参照だけを外す。 */
  forget?(): Promise<void>;
  /** 巡回のたびに呼ぶ。Outer Loop が有効にした設定の版を、再起動せずに入れ替える。 */
  refresh?(context: Context): Promise<void>;
  /** 依頼を会話ではなく自分の task で受ける役割のために、mailbox に渡す。 */
  requestTask?: MailboxHandlers["requestTask"];
  onEntry?: MailboxHandlers["onEntry"];
}

export interface SessionContext {
  readonly sessionId: string;
  readonly storage: PostgresStorage;
  readonly services: SessionServices;
  readonly replyTask: Task<RemoteReplyInput, { phase: "submit" } | { phase: "reply" }, null, object>;
  /** Harness.open の onWake に渡す。眠りの時刻を PostgreSQL に残し、Pod を手放しても起こせるようにする。 */
  readonly onWake: (wake: Wake) => void;
}

export interface RoleRuntime {
  readonly role: Role;
  open(session: SessionContext, context: Context): Promise<OpenedSession>;
}

export interface WorkerOptions {
  readonly pool: Pool;
  readonly schema: string;
  readonly role: RoleRuntime;
  /** Pod の名前。lease の holder になる。 */
  readonly holder: string;
  readonly capacity?: number;
  /** 受け持つ session。役割の会話だけか、作業の session だけか、両方か。省けば両方。 */
  readonly scope?: "all" | "colleague" | "desks";
  readonly leaseTtlMs?: number;
  readonly pollMs?: number;
  /** 仕事が無くなってから session を手放すまでの猶予。すぐに次の依頼が来るときの開き直しを避ける。 */
  readonly idleGraceMs?: number;
  readonly now?: () => number;
  readonly log?: (message: string, fields?: Record<string, unknown>) => void;
  /**
   * 固定層の停止スイッチで、この役割の session を開かず、開いている session も手放す理由。役割のコードが guard を
   * 入れなくても止まるよう、役割の外のここで確かめる。
   */
  readonly halted?: () => string | undefined;
  /**
   * 開いている session ごとに、もう続けてはいけない理由。返せば、その session に止める知らせを送る。builder の作業の session は、
   * 担当を外された Issue のものなら止める。builder の役割のコードは Meta が自動で merge できるので、使いすぎを止める上限は
   * 役割の外のここで持つ。
   */
  readonly released?: (sessionId: string) => Promise<string | undefined>;
  /** 今読んでいる固定層の版。session を開くたびに session の行に残す。 */
  readonly policyVersion?: () => string | undefined;
}

/** 開いている session が続けてよいかを確かめる間隔。 */
const RELEASE_CHECK_MS = 60_000;

interface OpenEntry {
  readonly sessionId: string;
  readonly lease: Lease;
  readonly opened: OpenedSession;
  wake: Wake;
  renewedAt: number;
  lastActivity: number;
  failed: boolean;
  releaseCheckedAt?: number;
  /** 閉じ始めた。前の drive の後片付けが、同じ会話を二度閉じないようにする。 */
  dropped?: boolean;
}

/**
 * 役割ごとの worker。状態を持たない Deployment の Pod として動き、lease が空いている session を拾って開き、
 * mailbox の指示を渡し、眠った session は閉じて Pod を手放す。Pod が落ちれば lease が切れ、別の Pod が resume する。
 */
export class Worker {
  readonly #options: WorkerOptions;
  readonly #directory: PostgresSessionDirectory;
  readonly #leases: LeaseManager;
  readonly #open = new Map<string, OpenEntry>();
  #listener: PoolClient | undefined;
  #wakeUp: (() => void) | undefined;
  #stopped = false;
  #releaseCheck: Promise<void> | undefined;

  constructor(options: WorkerOptions) {
    this.#options = options;
    this.#directory = new PostgresSessionDirectory(options.pool, options.schema);
    this.#leases = new LeaseManager({ pool: options.pool, schema: options.schema, ttlMs: options.leaseTtlMs ?? 30_000 });
  }

  get directory(): PostgresSessionDirectory {
    return this.#directory;
  }

  get openSessions(): readonly string[] {
    return [...this.#open.keys()];
  }

  harness(sessionId: string): Harness | undefined {
    return this.#open.get(sessionId)?.opened.harness;
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  #log(message: string, fields?: Record<string, unknown>): void {
    this.#options.log?.(message, { role: this.#options.role.role, holder: this.#options.holder, ...fields });
  }

  /** NOTIFY で起こされるか、poll の間隔が過ぎるまで待っては巡回する。 */
  async run(signal: AbortSignal): Promise<void> {
    signal.addEventListener("abort", () => this.#wakeUp?.(), { once: true });
    // データベースが一度落ちても process を終わらせない。誤りを記録し、間を空けてから巡回し直す。開いた session は
    // lease を持ったまま、次の巡回で続ける。
    let backoff = 0;
    try {
      while (!signal.aborted) {
        try {
          // NOTIFY の接続が取れなくても巡回は止めない。止めると、開いている session の lease が更新されずに切れる。
          await this.#listen().catch((error: unknown) => this.#log("mailbox listener failed", { error: String(error) }));
          await this.tick(BACKGROUND_CONTEXT);
          backoff = 0;
        } catch (error) {
          backoff = Math.min(backoff === 0 ? 1_000 : backoff * 2, 30_000);
          this.#log("worker round failed", { error: String(error), retryInMs: backoff });
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, backoff > 0 ? backoff : (this.#options.pollMs ?? 1_000));
          this.#wakeUp = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
    } finally {
      await this.stop();
    }
  }

  /** NOTIFY を受ける接続。切れたら捨て、次の巡回でつなぎ直す。つながらない間も、poll の間隔で巡回は続く。 */
  async #listen(): Promise<void> {
    if (this.#listener !== undefined || this.#stopped) return;
    const listener = await this.#options.pool.connect();
    listener.on("notification", (notification) => {
      if (notification.payload === this.#options.role.role) this.#wakeUp?.();
    });
    listener.on("error", (error) => {
      this.#log("mailbox listener failed", { error: String(error) });
      if (this.#listener === listener) this.#listener = undefined;
      listener.release(error);
    });
    try {
      await listener.query(`LISTEN ${MAILBOX_CHANNEL}`);
    } catch (error) {
      listener.release(error as Error);
      throw error;
    }
    this.#listener = listener;
  }

  /** 一回の巡回。テストからも呼ぶ。 */
  async tick(context: Context): Promise<void> {
    if (this.#stopped) return;
    const halted = this.#options.halted?.();
    if (halted !== undefined) {
      for (const entry of [...this.#open.values()]) {
        this.#log("session halted", { sessionId: entry.sessionId, reason: halted });
        await this.#drop(entry, true, context);
      }
      return;
    }
    // 新しい session を取る前に、開いている session の lease を更新する。取る側の問い合わせや session を開く処理が投げたり
    // 遅れたりしても、開いている session の lease は切らさない。切れると、別の Pod が同じ task を開き、ここで進めている
    // phase の外への副作用と重なる。
    await this.#renewAll(context);
    this.#startReleaseCheck();
    try {
      await this.#claim(context);
    } catch (error) {
      this.#log("claiming sessions failed", { error: String(error) });
    }
    for (const entry of [...this.#open.values()]) {
      try {
        await this.#serve(entry, context);
      } catch (error) {
        this.#log("session failed", { sessionId: entry.sessionId, error: String(error) });
        await this.#drop(entry, false, context);
      }
    }
  }

  /**
   * 一つの session を、仕事が無くなって手放すまで動かす。Temporal の session の workflow が出す activity から呼ぶ。どの worker が
   * どの session を動かすかは Temporal が決め、ここでは lease を取って Pi Durable の session を開き、巡回と同じく mailbox の指示を
   * 渡し続ける。動いている間は heartbeat を送り、キャンセルを受けたら今の呼び出しが終わったところで閉じて lease を手放す。
   * 別の worker が lease を持っていれば、取れるまで Temporal に試し直させるため投げる。
   */
  async drive(sessionId: string, hooks: DriveHooks, context: Context): Promise<"idle" | "closed"> {
    // 固定層の停止スイッチが入っていれば開かない。Temporal が間を空けて試し直し、外したあとで開く。
    const halted = this.#options.halted?.();
    if (halted !== undefined) throw new SessionHaltedError(sessionId, halted);
    // 止まりかけの worker は開かずに返す。開いてから手放すと、配り直されるたびに session を開いては閉じる。
    if (this.#stopped) throw new SessionHandedOffError(sessionId, "the worker is stopping");
    // Temporal が期限を過ぎた drive を試し直し、同じ Pod に配ることがある。lease は同じ持ち主なら取り直せるので、前の drive の
    // 会話を閉じないまま上書きすると、二つの会話が同じ sandbox で重なって動く。前の会話は手元だけ閉じ、sandbox は眠らせずに
    // 新しい会話に引き継ぐ。
    const stale = this.#open.get(sessionId);
    if (stale !== undefined) {
      this.#log("replacing a stale drive", { sessionId });
      await this.#drop(stale, false, context);
    }
    const lease = await this.#leases.acquire(sessionId, this.#options.holder);
    if (lease === undefined) throw new SessionBusyError(sessionId);
    try {
      await this.#openSession(sessionId, lease, context);
    } catch (error) {
      await this.#leases.release(lease);
      throw error;
    }
    const entry = this.#open.get(sessionId)!;
    const started = this.#now();
    try {
      while (this.#open.get(sessionId) === entry) {
        const stopNow = this.#options.halted?.();
        if (stopNow !== undefined) {
          this.#log("session halted", { sessionId, reason: stopNow });
          await this.#drop(entry, true, context);
          throw new SessionHaltedError(sessionId, stopNow);
        }
        this.#startReleaseCheck();
        if (this.#open.get(sessionId) !== entry) break;
        if (hooks.signal.aborted || this.#stopped) {
          // 縮めるときと止めるときは、閉じて lease を手放す。Temporal は別の worker に配り直し、その worker が続きから開く。
          await this.#drop(entry, true, context);
          throw new SessionHandedOffError(sessionId, this.#stopped ? "the worker is stopping" : "the drive was cancelled");
        }
        try {
          await this.#serve(entry, context);
        } catch (error) {
          this.#log("session failed", { sessionId, error: String(error) });
          if (this.#open.get(sessionId) === entry) await this.#drop(entry, false, context);
          throw error;
        }
        hooks.heartbeat({ sessionId, holder: this.#options.holder, runningForMs: this.#now() - started, active: entry.wake.active });
        if (this.#open.get(sessionId) !== entry) break;
        // 待ち終えたら abort の聞き手を外す。外さないと、長く動く session の activity の signal に毎秒一つずつたまる。
        await new Promise<void>((resolve) => {
          const done = () => {
            clearTimeout(timer);
            hooks.signal.removeEventListener("abort", done);
            resolve();
          };
          const timer = setTimeout(done, this.#options.pollMs ?? 1_000);
          hooks.signal.addEventListener("abort", done, { once: true });
        });
      }
    } finally {
      if (this.#open.get(sessionId) === entry) await this.#drop(entry, true, context);
    }
    // 止まる worker が閉じた session は、仕事が残っていても手放しただけなので、別の worker に配り直させる。
    if (this.#stopped) throw new SessionHandedOffError(sessionId, "the worker is stopping");
    const status = await this.#directory.status(sessionId).catch(() => undefined);
    return status === "closed" ? "closed" : "idle";
  }

  async #renewAll(context: Context): Promise<void> {
    for (const entry of [...this.#open.values()]) {
      const now = this.#now();
      if (now - entry.renewedAt < this.#leases.ttlMs / 3) continue;
      try {
        if (await this.#leases.renew(entry.lease)) entry.renewedAt = now;
        else {
          this.#log("session failed", { sessionId: entry.sessionId, error: "lease lost" });
          await this.#drop(entry, false, context);
        }
      } catch (error) {
        // データベースに届かないときは、lease が切れるまで持ったまま次の巡回で試し直す。
        this.#log("renewing a lease failed", { sessionId: entry.sessionId, error: String(error) });
      }
    }
  }

  /**
   * 手放す確かめを、lease の更新と session の進みを待たせずに裏で始める。確かめは session ごとに GitHub を呼び、rate limit の
   * 間は一回に一分ほど待つので、待ってから lease を更新すると TTL を越えて lease を失い、別の Pod が同じ session を開く。
   * 前の確かめが終わるまでは、次を始めない。
   */
  #startReleaseCheck(): void {
    if (this.#releaseCheck !== undefined) return;
    this.#releaseCheck = this.#checkReleased().finally(() => {
      this.#releaseCheck = undefined;
    });
  }

  /** 続けてはいけなくなった session に、止める知らせを送る。確かめるのは session ごとに一分に一度。 */
  async #checkReleased(): Promise<void> {
    const released = this.#options.released;
    if (released === undefined) return;
    const now = (this.#options.now ?? Date.now)();
    for (const entry of this.#open.values()) {
      if (entry.releaseCheckedAt !== undefined && now - entry.releaseCheckedAt < RELEASE_CHECK_MS) continue;
      entry.releaseCheckedAt = now;
      try {
        const reason = await released(entry.sessionId);
        if (reason === undefined) continue;
        this.#log("session released", { sessionId: entry.sessionId, reason });
        await this.#directory.send(`release:${entry.sessionId}`, entry.sessionId, { kind: "abort", reason });
      } catch (error) {
        // 確かめられないときは止めない。GitHub が落ちている間に、進んでいる作業を止めない。
        this.#log("checking whether a session was released failed", { sessionId: entry.sessionId, error: String(error) });
      }
    }
  }

  async #claim(context: Context): Promise<void> {
    const room = (this.#options.capacity ?? 20) - this.#open.size;
    if (room <= 0) return;
    const ids = await this.#directory.claimable(this.#options.role.role, room, [...this.#open.keys()], this.#options.scope ?? "all");
    for (const sessionId of ids) {
      const lease = await this.#leases.acquire(sessionId, this.#options.holder);
      if (lease === undefined) continue;
      try {
        await this.#openSession(sessionId, lease, context);
      } catch (error) {
        this.#log("could not open session", { sessionId, error: String(error) });
        await this.#leases.release(lease);
      }
    }
  }

  // session を開く処理と動かす処理は、その session の中で進める。GitHub と Slack の client は、ここで決めた session を認証の
  // proxy に伝える。
  #openSession(sessionId: string, lease: Lease, context: Context): Promise<void> {
    return inSession(sessionId, () => this.#openSessionIn(sessionId, lease, context));
  }

  async #openSessionIn(sessionId: string, lease: Lease, context: Context): Promise<void> {
    const storage = await PostgresStorage.open({
      pool: this.#options.pool,
      schema: this.#options.schema,
      sessionId,
      lease: { manager: this.#leases, lease },
    });
    const services: SessionServices = {
      sessionId,
      directory: this.#directory,
      sessionCost: (id) => sessionCost(this.#options.pool, this.#options.schema, id),
    };
    const entryRef: { current?: OpenEntry } = {};
    const onWake = (wake: Wake) => {
      if (entryRef.current !== undefined) entryRef.current.wake = wake;
      this.#directory.setWake(sessionId, wake, lease).catch((error: unknown) => {
        this.#log("could not record wake", { sessionId, error: String(error) });
      });
    };
    const opened = await this.#options.role.open(
      { sessionId, storage, services, replyTask: createRemoteReplyTask(services, { withholdAnswer: this.#options.role.role === "judge" }), onWake },
      context,
    );
    const now = this.#now();
    const entry: OpenEntry = {
      sessionId,
      lease,
      opened,
      wake: opened.harness.wake(),
      renewedAt: now,
      lastActivity: now,
      failed: false,
    };
    entryRef.current = entry;
    this.#open.set(sessionId, entry);
    void opened.harness.closed.then((end) => {
      if (end.kind === "failed") entry.failed = true;
    });
    // どの固定層の版の下で開いたかを残す。残せなくても開くのはやめない。版は監査の記録の行にも載る。
    const version = this.#options.policyVersion?.();
    if (version !== undefined) await this.#directory.stampPolicy(sessionId, version).catch((error: unknown) => this.#log("could not stamp the policy version", { sessionId, error: String(error) }));
    // 前の Pod が残した仕事と、期限の来た眠りを続ける。
    await this.#directory.setWake(sessionId, { active: true }, lease);
    opened.harness.resume();
    this.#log("opened session", { sessionId, token: lease.token });
  }

  #serve(entry: OpenEntry, context: Context): Promise<void> {
    return inSession(entry.sessionId, () => this.#serveIn(entry, context));
  }

  async #serveIn(entry: OpenEntry, context: Context): Promise<void> {
    if (entry.failed) throw new Error("harness failed");
    const now = this.#now();
    if (now - entry.renewedAt >= this.#leases.ttlMs / 3) {
      if (!(await this.#leases.renew(entry.lease))) throw new Error("lease lost");
      entry.renewedAt = now;
    }
    const { harness } = entry.opened;
    await entry.opened.refresh?.(context);
    const result = await deliverMailbox(
      harness,
      { sessionId: entry.sessionId, directory: this.#directory },
      createRemoteReplyTask({ sessionId: entry.sessionId, directory: this.#directory }, { withholdAnswer: this.#options.role.role === "judge" }),
      {
        conversationFor: (ctx) => entry.opened.conversationFor(ctx),
        abort: async (reason, ctx) => {
          await entry.opened.abort(reason, ctx);
          await this.#directory.close(entry.sessionId);
        },
        report: (error, message) => this.#log("mailbox delivery failed", { id: message.id, error: String(error) }),
        ...(entry.opened.requestTask === undefined ? {} : { requestTask: entry.opened.requestTask }),
        ...(entry.opened.onEntry === undefined ? {} : { onEntry: entry.opened.onEntry }),
      },
      context,
    );
    // 待っている間に、同じ Pod で試し直された drive がこの会話を閉じていれば、後片付けはもう済んでいる。
    if (entry.dropped === true) return;
    if (result.aborted) {
      await this.#drop(entry, true, context);
      return;
    }
    if (result.delivered > 0) entry.lastActivity = now;
    const wake = harness.wake();
    entry.wake = wake;
    if (wake.active || (wake.at !== undefined && wake.at <= now)) {
      // onWake を渡すと Harness は眠りの timer を持たない。期限の来た眠りがあると wake は active になるが、
      // host が resume を呼ぶまで動かないので、worker が起こす。
      harness.resume();
      entry.lastActivity = now;
      return;
    }
    if (now - entry.lastActivity >= (this.#options.idleGraceMs ?? 10_000)) {
      // 何もすることが無い session は閉じて、Pod の資源を手放す。期限か指示が来れば、どこかの Pod がまた開く。
      await this.#drop(entry, true, context);
    }
  }

  async #drop(entry: OpenEntry, wantClean: boolean, context: Context): Promise<void> {
    if (entry.dropped === true) return;
    entry.dropped = true;
    // 消すのは自分の記録だけにする。同じ Pod で試し直された drive が開いた新しい会話の記録を、前の drive の後片付けが消すと、
    // 新しい会話は閉じられないまま動き続け、lease も期限が切れるまで残る。
    if (this.#open.get(entry.sessionId) === entry) this.#open.delete(entry.sessionId);
    // 閉じる前に、まだ lease の持ち主かを確かめ直す。renew は巡回の中でしか走らないので、その間に lease が切れて別の Pod が
    // 開いていれば、その Pod の sandbox を眠らせたり消したりしてしまう。持ち主でなければ、手元だけを閉じる。
    const clean = wantClean && (await this.#leases.renew(entry.lease).catch(() => false));
    // 閉じる前の wake を残す。動いている仕事があれば active のままにして、別の Pod がすぐに拾えるようにする。
    const wake = entry.failed ? entry.wake : entry.opened.harness.wake();
    try {
      // 先に会話を閉じて、動いているツールの呼び出しを終わらせる。呼び出しが残ったまま sandbox を手放すと、使用中の sandbox は
      // 眠らせないので、眠らせないまま手元から外れ、どの Pod も眠らせない sandbox が動き続ける。
      await entry.opened.harness.close(context);
      // lease を失ったときは、別の Pod がすでにこの session を開いて sandbox を使っている。外の資源には触らず、手元だけを閉じる。
      if (clean) await entry.opened.close?.(context);
      else await entry.opened.forget?.();
    } catch (error) {
      this.#log("close failed", { sessionId: entry.sessionId, error: String(error) });
    }
    if (clean) {
      await this.#directory.setWake(entry.sessionId, wake, entry.lease);
      await this.#leases.release(entry.lease);
    }
    this.#log("released session", { sessionId: entry.sessionId, clean });
  }

  async stop(): Promise<void> {
    if (this.#stopped) return;
    this.#stopped = true;
    // rolling update で止まるときは、閉じてから lease を手放す。lease の期限を待たずに別の Pod が続きを拾う。
    for (const entry of [...this.#open.values()]) await this.#drop(entry, true, BACKGROUND_CONTEXT);
    if (this.#listener !== undefined) {
      await this.#listener.query(`UNLISTEN ${MAILBOX_CHANNEL}`).catch(() => undefined);
      this.#listener.release();
      this.#listener = undefined;
    }
  }
}
