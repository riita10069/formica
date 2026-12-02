import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { Connection, isConnectionLost, RemoteExecutionEnv } from "@earendil-works/pi-env";
import { JustBashEnv } from "./just-bash-env.ts";
import type { SandboxProvider } from "./provider.ts";

export type SandboxMode = "light" | "heavy";

const TRACK = Symbol.for("formica.sandbox.track");

/**
 * env の connection を直に使う長い仕事を、sandbox を使っている時間に数える。MCP のサーバーのように env の関数を通らずに
 * daemon と話すものは、数えないと仕事の途中で暇とみなされ、pause される。router の env でなければそのまま動かす。
 */
export function trackUse<T>(env: unknown, run: () => Promise<T>): Promise<T> {
  const track = (env as Record<symbol, unknown> | undefined)?.[TRACK] as ((run: () => Promise<T>) => Promise<T>) | undefined;
  return track === undefined ? run() : track(run);
}

interface HeavyEntry {
  readonly env: RemoteExecutionEnv;
  readonly connection: Connection;
  /** provider が名乗った sandbox の名前。監査の記録に載せる。 */
  readonly claim?: string;
  lastUsed: number;
  /** 実行中の呼び出しの数。長いビルドの途中で pause しないよう、0 でなければ sweep から外す。 */
  inflight: number;
  /** 接続が切れたら立てる。次の呼び出しで新しい sandbox を取る。 */
  broken: boolean;
  /**
   * session を手放したが、呼び出しが動いていたので手元に残した。sweep は呼び出しが終われば眠らせずに外す。手放した session は
   * 別の Pod が同じ sandbox を掴んで使っていることがあり、この Pod が眠らせると、その Pod の作業を止めてしまう。
   */
  detached?: boolean;
}

export interface RouterOptions {
  readonly provider: SandboxProvider;
  readonly pool: string;
  /** これより長く使われていない重い sandbox は pause して、計算資源を手放す。 */
  readonly idleMs: number;
  readonly now?: () => number;
  readonly onLog?: (text: string) => void;
  /**
   * その key の session を眠らせる間だけ取る。誰も持っていなければ取って、手放す関数を返し、誰かが持っていれば undefined を返す。
   * 手放したあとに呼び出しが終わった sandbox は、取れたときだけ眠らせる。取ってから眠らせ終えるまで、ほかの Pod はその session を
   * 開けないので、眠らせている最中に別の Pod が使い始めることはない。渡さなければ眠らせない。
   */
  readonly reserve?: (key: string) => Promise<(() => Promise<void>) | undefined>;
  /**
   * 重い sandbox で流したすべての command の記録を受け取る。harness は JSON の一行にして Pod の標準出力に書く。sandbox の中の
   * process は自分の命令の記録を消せず、モデルが選ぶツールも記録を止められない。
   */
  readonly audit?: (record: ExecAudit) => void;
}

/** 重い sandbox で流した一つの command の記録。 */
export interface ExecAudit {
  readonly event: "sandbox.exec";
  readonly at: string;
  /** router の key。役割の session の ID。 */
  readonly session: string;
  readonly claim?: string;
  readonly command: string | readonly string[];
  readonly cwd: string;
  /** command が終わった exit code。起動できなかったときや打ち切られたときは無い。 */
  readonly exitCode?: number;
  readonly error?: string;
  readonly durationMs: number;
}

/** 記録に載せる command の長さの上限。ファイルの中身を heredoc で書く command も、記録の一行を膨らませすぎない。 */
export const AUDIT_COMMAND_CHARS = 4000;

/** 記録を JSON の一行にして、この process の標準出力に書く。Pod の log として cluster の log の収集に載る。 */
export const auditToStdout = (record: ExecAudit): void => {
  process.stdout.write(`${JSON.stringify(record)}\n`);
};

/**
 * ツール呼び出しを、軽い sandbox と重い sandbox のどちらかに振り分ける。Pi Durable の env 関数は
 * 呼び出しのたびに会話の ID を受け取るので、会話ごとに決めた mode で振り分ける。
 * sandbox が壊れても harness は止めない。その呼び出しはツールのエラーとしてモデルに返り、次の呼び出しで新しい sandbox を取る。
 */
export class SandboxRouter {
  readonly #options: RouterOptions;
  readonly #light = new Map<string, JustBashEnv>();
  readonly #pausing = new Map<string, Promise<void>>();
  readonly #heavy = new Map<string, HeavyEntry>();
  /**
   * 手元から外したが、眠らせるか消すのに失敗した sandbox。外したまま忘れると、動き続ける sandbox を誰も見張らず、KEDA の
   * sandbox の上限からも漏れる。sweep が試し直し、終わるまで load に数える。reserve の印が付いたものは、session を手放した
   * あとに残ったので、試し直すたびに session の lease を取ってから眠らせる。
   */
  readonly #unsettled = new Map<string, { readonly op: "pause" | "remove"; readonly reserve: boolean }>();
  readonly #claiming = new Map<string, Promise<HeavyEntry>>();
  /**
   * Pod が止まり始めたか。止まる Pod の接続が切れても、sandbox が壊れたのではない。壊れたとみなして消すと、次の Pod が同じ
   * sandbox につなぎ直せず、件の途中の作業が消える (formica#12)。
   */
  #draining = false;

  constructor(options: RouterOptions) {
    this.#options = options;
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  light(key: string, cwd = "/work"): ExecutionEnv {
    let env = this.#light.get(key);
    if (env === undefined) {
      env = new JustBashEnv({ id: `light:${key}`, cwd });
      this.#light.set(key, env);
    }
    return env;
  }

  /**
   * 重い sandbox。初めての key か、前の sandbox が壊れたときは provider から取り直す。prepare は取り直したときに一度だけ、
   * ほかの呼び出しに渡す前に流す。作業ツリーを戻している途中の空の sandbox で、ほかの呼び出しが動かないようにする。
   */
  /**
   * 重い sandbox を取る。pool を渡せばその pool の雛形から取り、渡さなければ router の既定の pool から取る。製品ごとの toolchain と
   * 周りの部品を持つ雛形を、固定層の rig が選べるようにするため。
   */
  async heavy(key: string, labels: Readonly<Record<string, string>> = {}, prepare?: (env: ExecutionEnv) => Promise<void>, pool?: string): Promise<{ env: ExecutionEnv; fresh: boolean }> {
    const existing = this.#heavy.get(key);
    if (existing !== undefined && !existing.broken) {
      // 手放したあとに同じ session をこの Pod で開き直したら、この Pod がまた持ち主になる。手放した印を残すと、sweep が使って
      // いる最中の sandbox の接続を閉じ、起動した製品ごと止めてしまう。
      existing.detached = false;
      existing.lastUsed = this.#now();
      return { env: this.#guard(key, existing), fresh: false };
    }
    // 止まる Pod は新しく取らず、壊れたものも消さない。次の Pod が同じ claim につなぎ直す。
    if (this.#draining) throw new Error(`sandbox ${key} is not claimed while this Pod stops; the next Pod reconnects to it`);
    let claiming = this.#claiming.get(key);
    if (claiming === undefined) {
      // 壊れた sandbox は作業領域ごと捨て、新しい sandbox を git bundle から戻す。捨てるところから一つの claim にして、
      // 最初の await より前に登録する。捨てている間に来た呼び出しが、消している途中の claim を掴まないようにする。
      const broken = existing?.broken === true ? existing : undefined;
      if (broken !== undefined) {
        this.#heavy.delete(key);
        broken.connection.close();
      }
      const removeFirst = this.#unsettled.get(key)?.op === "remove";
      claiming = (async () => {
        // 眠らせている途中の sandbox は、眠り終えてから取る。先に取ると、まだ動いていると見てつないだあとで眠らされる。
        await this.#pausing.get(key)?.catch(() => undefined);
        // 壊れて消し損ねた sandbox も、取り直す前に消す。provider は残った claim をそのまま使い回すので、消さずに取ると壊れたものが返る。
        // 消すのに失敗したら、消し損ねた印を残して投げる。印が無いと、sweep も次の取り直しも壊れた sandbox を見失い、provider が
        // 残った claim を使い回して壊れたものを返す。
        if (broken !== undefined || removeFirst) {
          try {
            await this.#options.provider.release(key);
          } catch (error) {
            this.#unsettled.set(key, { op: "remove", reserve: false });
            throw error;
          }
        }
        return this.#claim(key, labels, prepare, pool);
      })().finally(() => this.#claiming.delete(key));
      // 眠らせ損ねた印は、取り終えるまで残す。取り直しが失敗すると、動き続ける sandbox を誰も見張らなくなる。取っている途中は
      // sweep の試し直しが key を飛ばすので、眠らせない。
      this.#claiming.set(key, claiming);
    }
    const entry = await claiming;
    return { env: this.#guard(key, entry), fresh: true };
  }

  async #claim(key: string, labels: Readonly<Record<string, string>>, prepare?: (env: ExecutionEnv) => Promise<void>, pool?: string): Promise<HeavyEntry> {
    if (pool !== undefined && !/^[a-z0-9-]{1,63}$/.test(pool)) throw new Error(`Not a sandbox pool: ${pool.slice(0, 80)}`);
    let handle: Awaited<ReturnType<SandboxProvider["claim"]>>;
    try {
      handle = await this.#options.provider.claim(key, { pool: pool ?? this.#options.pool, labels });
    } catch (error) {
      // 眠っていた sandbox を起こしたあと、用意を待つ期限を越えて投げることがある。Pod はあとから立ち上がるので、眠らせ損ねた
      // 印を付けて sweep に眠らせる。印が無いと、誰も数えず眠らせない sandbox が残る。
      this.#unsettled.set(key, { op: "pause", reserve: false });
      throw error;
    }
    const connection = new Connection({
      command: () => handle.daemonCommand(),
      ...(this.#options.onLog === undefined ? {} : { onLog: this.#options.onLog }),
    });
    const env = new RemoteExecutionEnv({ connection, id: `heavy:${key}`, cwd: handle.workdir });
    const entry: HeavyEntry = { env, connection, lastUsed: this.#now(), inflight: 0, broken: false, ...(handle.claim === undefined ? {} : { claim: handle.claim }) };
    try {
      if (prepare !== undefined) await prepare(this.#guard(key, entry));
    } catch (error) {
      connection.close();
      // 準備の途中で sandbox が壊れたと分かったら、消し損ねた印を付ける。次の取り直しは先に消し、同じ壊れた claim を取り直し
      // 続けない。壊れていなければ、消さずに眠らせ損ねた印を付ける。眠りから起こした sandbox には、最後の snapshot のあとの作業が
      // 残っている。印を付けないと、claim した sandbox は動いたまま、sweep も detach も数えも見ず、誰も眠らせない。
      this.#unsettled.set(key, { op: entry.broken ? "remove" : "pause", reserve: false });
      throw error;
    }
    // 準備が済んでから登録する。それまでに来た呼び出しは、同じ claim を待つ。
    this.#heavy.set(key, entry);
    // 取り直した sandbox は、この Pod がまた使っているので、眠らせ損ねた印を外す。
    this.#unsettled.delete(key);
    return entry;
  }

  /**
   * ツールの結果が誤りなら、sandbox がまだ生きているかを daemon に聞いて確かめる。daemon が起動しない、
   * あるいは答えないなら、その sandbox は壊れたものとして扱う。誤りの種類だけでは、起動の失敗と命令の失敗を見分けられないため。
   */
  #guard(key: string, entry: HeavyEntry): ExecutionEnv {
    const check = async (failure: unknown): Promise<void> => {
      if (entry.broken || this.#draining) return;
      if (isConnectionLost(failure)) {
        entry.broken = true;
      } else {
        try {
          await entry.connection.info(AbortSignal.timeout(5_000));
        } catch {
          entry.broken = true;
        }
      }
      // 理由を添える。exec の権限が足りないときも Pod が消えたときも同じ形で壊れるので、理由がないと見分けられない。
      if (entry.broken) this.#options.onLog?.(`sandbox ${key} is gone (${reasonOf(failure)}); the next call claims a new one`);
    };
    const touch = () => (entry.lastUsed = this.#now());
    const audit = this.#options.audit;
    // exec は始めた時刻と終わり方を記録する。記録の失敗で command の結果を変えない。
    const record = (args: unknown[], started: number, settled: { ok?: boolean; value?: { exitCode?: number }; error?: unknown } | undefined, thrown?: unknown) => {
      if (audit === undefined) return;
      try {
        const [command, options] = args as [string | readonly string[], { cwd?: string } | undefined];
        const exitCode = settled?.ok === true ? settled.value?.exitCode : undefined;
        const failure = thrown ?? (settled?.ok === false ? settled.error : undefined);
        audit({
          event: "sandbox.exec",
          at: new Date(started).toISOString(),
          session: key,
          ...(entry.claim === undefined ? {} : { claim: entry.claim }),
          command: typeof command === "string" ? command.slice(0, AUDIT_COMMAND_CHARS) : command.map((a) => String(a).slice(0, AUDIT_COMMAND_CHARS)),
          cwd: options?.cwd ?? entry.env.cwd,
          ...(exitCode === undefined ? {} : { exitCode }),
          ...(failure === undefined ? {} : { error: reasonOf(failure) }),
          durationMs: Date.now() - started,
        });
      } catch {
        // 記録を受け取る側の誤りは、ツールの呼び出しに返さない。
      }
    };
    const done = () => {
      entry.inflight = Math.max(0, entry.inflight - 1);
      touch();
    };
    return new Proxy(entry.env, {
      get(target, property, receiver) {
        if (property === TRACK) {
          return async <T>(run: () => Promise<T>): Promise<T> => {
            touch();
            entry.inflight++;
            try {
              return await run();
            } catch (error) {
              await check(error);
              throw error;
            } finally {
              done();
            }
          };
        }
        const value = Reflect.get(target, property, receiver) as unknown;
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          touch();
          const started = Date.now();
          const result = (value as (...a: unknown[]) => unknown).apply(target, args);
          if (!(result instanceof Promise)) return result;
          // 呼び出しが終わるまでを使っている時間に数え、終わったときにも使った時刻を進める。
          entry.inflight++;
          return result.then(
            async (settled: unknown) => {
              done();
              if (property === "exec") record(args, started, settled as never);
              const failed = settled as { ok?: boolean; error?: unknown };
              if (failed.ok === false) await check(failed.error);
              return settled;
            },
            async (error: unknown) => {
              done();
              if (property === "exec") record(args, started, undefined, error);
              await check(error);
              throw error;
            },
          );
        };
      },
    });
  }

  /** 今持っている重い sandbox と、動いているツール呼び出しの数。worker が heartbeat に載せ、KEDA が sandbox の上限の計算に使う。 */
  get load(): { readonly sandboxes: number; readonly tools: number } {
    let tools = 0;
    for (const entry of this.#heavy.values()) tools += entry.inflight;
    let unsettled = 0;
    for (const key of this.#unsettled.keys()) if (!this.#heavy.has(key)) unsettled++;
    return { sandboxes: this.#heavy.size + unsettled, tools };
  }

  /** 使われていない重い sandbox を pause する。worker が定期的に呼ぶ。 */
  /** sandbox を眠らせる。眠らせている間は、同じ key の取り直しを待たせる。 */
  async #pause(key: string): Promise<void> {
    await this.#settle(key, () => this.#options.provider.pause(key));
  }

  /**
   * sandbox を消す。眠らせるときと同じく、終わるまで次の claim を待たせる。消している途中の claim を次の呼び出しが掴むと、
   * 壊れる途中の sandbox に命令を送るか、claim が消えるまで待って失敗する。
   */
  async #remove(key: string): Promise<void> {
    await this.#settle(key, () => this.#options.provider.release(key));
  }

  /** 手元から外した sandbox を眠らせるか消す。失敗したら、sweep が試し直すように残し、投げない。 */
  async #retire(key: string, op: "pause" | "remove", reserve: boolean): Promise<boolean> {
    try {
      await (op === "pause" ? this.#pause(key) : this.#remove(key));
      this.#unsettled.delete(key);
      return true;
    } catch (error) {
      this.#unsettled.set(key, { op, reserve });
      this.#options.onLog?.(`sandbox ${key} could not be ${op === "pause" ? "paused" : "removed"} (${reasonOf(error)}); the sweep tries again`);
      return false;
    }
  }

  /** 眠らせ損ねた sandbox を試し直す。手放したあとに残ったものは、session を誰も持っていないと確かめてから眠らせる。 */
  async #retryUnsettled(): Promise<string[]> {
    const paused: string[] = [];
    for (const [key, { op, reserve }] of [...this.#unsettled]) {
      // 取り直している途中の sandbox は、この Pod がまた使うので眠らせない。取り終えるまでは #heavy に無いので、それだけを
      // 見ると、準備の途中で眠らせ、取り終えた entry が眠った sandbox を指す。印は消さずに残す。取り直しが失敗すれば、次の
      // sweep がまた試す。取り終えれば #claim が印を外す。
      if (this.#claiming.has(key)) continue;
      if (this.#heavy.has(key)) {
        this.#unsettled.delete(key);
        continue;
      }
      if (!reserve) {
        if ((await this.#retire(key, op, false)) && op === "pause") paused.push(key);
        continue;
      }
      if (this.#options.reserve === undefined) {
        this.#unsettled.delete(key);
        continue;
      }
      let release: (() => Promise<void>) | undefined;
      try {
        release = await this.#options.reserve(key);
      } catch {
        // lease を読めなければ、次の sweep でまた試す。
        continue;
      }
      // 別の Pod が session を持っていれば、その Pod が sandbox を使うので、この Pod は手を引く。
      if (release === undefined) {
        this.#unsettled.delete(key);
        continue;
      }
      try {
        if ((await this.#retire(key, op, true)) && op === "pause") paused.push(key);
      } finally {
        await release().catch(() => undefined);
      }
    }
    return paused;
  }

  async #settle(key: string, op: () => Promise<void>): Promise<void> {
    const earlier = this.#pausing.get(key);
    const settling = (async () => {
      await earlier?.catch(() => undefined);
      await op();
    })().finally(() => {
      if (this.#pausing.get(key) === settling) this.#pausing.delete(key);
    });
    this.#pausing.set(key, settling);
    await settling;
  }

  async sweep(): Promise<readonly string[]> {
    // 止まる Pod は sandbox に手を出さない。次の Pod がつなぎ直す。
    if (this.#draining) return [];
    const paused = await this.#retryUnsettled();
    for (const [key, entry] of this.#heavy) {
      // 手放した sandbox は、壊れていても消さずに手元から外すだけにする。別の Pod が同じ sandbox を使っているかもしれない。
      if (entry.detached === true && (entry.inflight === 0 || entry.broken)) {
        this.#heavy.delete(key);
        entry.connection.close();
        // 止めた session や閉じた session は誰も開き直さないので、眠らせなければ動き続ける。持っている Pod がいないと確かめて
        // から眠らせる。確かめられなければ、別の Pod が使っているかもしれないので眠らせない。
        const release = entry.broken || this.#options.reserve === undefined ? undefined : await this.#options.reserve(key).catch(() => undefined);
        if (release !== undefined) {
          try {
            if (await this.#retire(key, "pause", true)) paused.push(key);
          } finally {
            await release().catch(() => undefined);
          }
        }
        continue;
      }
      if (entry.broken) {
        // 壊れた sandbox は眠らせずに消す。眠らせて手元から外すと、次の呼び出しが壊れたことを知らずに同じものを取り直す。
        this.#heavy.delete(key);
        entry.connection.close();
        await this.#retire(key, "remove", false);
        continue;
      }
      if (entry.inflight > 0 || this.#now() - entry.lastUsed < this.#options.idleMs) continue;
      this.#heavy.delete(key);
      entry.connection.close();
      if (await this.#retire(key, "pause", false)) paused.push(key);
    }
    return paused;
  }

  /**
   * session の軽い sandbox を手元から消す。軽い sandbox は Pod のメモリにしか無いので、session を手放したあとも持ち続けると、
   * 開いては閉じる session の分だけ Pod のメモリが増え続ける。次に開いた Pod は依頼の土台から作り直す。
   */
  dropLight(key: string): void {
    this.#light.delete(key);
    for (const light of [...this.#light.keys()]) if (light.startsWith(`${key}:`)) this.#light.delete(light);
  }

  /**
   * session を手放すとき、この Pod が持つその session の sandbox を手元から外す。外した sandbox は、この Pod の sweep が
   * 後から pause しない。別の Pod が同じ session を開いて同じ sandbox を使っていても、止めてしまわないため。
   * pause を true にすると、手放す前に眠らせる。lease を失ったときは別の Pod が使っているかもしれないので眠らせない。
   */
  async detach(key: string, pause: boolean): Promise<void> {
    this.dropLight(key);
    const entry = this.#heavy.get(key);
    if (entry === undefined) {
      // 開いている間に眠らせ損ねた sandbox は、lease を持っている今のうちに試し直す。だめなら、手放したあとは lease を取って
      // から試し直す。lease を失ったときは、別の Pod が使っているかもしれないので手を引く。
      const unsettled = this.#unsettled.get(key);
      if (unsettled !== undefined && pause) await this.#retire(key, unsettled.op, false).then((done) => done || this.#unsettled.set(key, { ...unsettled, reserve: true }));
      else this.#unsettled.delete(key);
      return;
    }
    // まだ動いているツールの呼び出しがあれば、終わるまで手元に残して load に数える。手元から外すと、動いている sandbox が
    // KEDA の sandbox の上限から漏れる。終わったら sweep が眠らせずに外す。眠らせないのは、別の Pod がもう同じ sandbox を
    // 掴んでいるかもしれないから。
    if (pause && !entry.broken && entry.inflight > 0) {
      entry.detached = true;
      return;
    }
    this.#heavy.delete(key);
    entry.connection.close();
    // 壊れた sandbox は、手放す前に消す。眠らせて残すと、次に開いた Pod が壊れたものを取り直す。
    if (pause && !(await this.#retire(key, entry.broken ? "remove" : "pause", false))) this.#unsettled.set(key, { op: entry.broken ? "remove" : "pause", reserve: true });
  }

  /** task が終わったとき、その task の sandbox をすべて消す。軽い sandbox は会話ごとに key の後ろに会話の ID を付けて作るので、それも消す。 */
  async release(key: string): Promise<void> {
    this.dropLight(key);
    // 取っている途中の sandbox は、取り終えてから消す。待たずに消すと、取り終えた claim が手元に残り、同じ key の次の task が
    // 前の task の sandbox を受け取る。
    await this.#claiming.get(key)?.catch(() => undefined);
    const entry = this.#heavy.get(key);
    this.#heavy.delete(key);
    entry?.connection.close();
    this.#unsettled.delete(key);
    await this.#remove(key);
  }

  /**
   * この Pod がつないでいる重い sandbox があれば、その env で run を流して結果を返す。無いか壊れていれば流さずに undefined を返す。
   * 止めた run の作業領域を消す前に包むのに使う。眠った sandbox を包むためだけに起こすと、消す前に数分待つので起こさない。
   */
  async ifLive<T>(key: string, run: (env: ExecutionEnv) => Promise<T>): Promise<T | undefined> {
    await this.#claiming.get(key)?.catch(() => undefined);
    const entry = this.#heavy.get(key);
    if (entry === undefined || entry.broken) return undefined;
    return run(this.#guard(key, entry));
  }

  /** Pod が止まり始めたことを知らせる。このあとは、接続が切れても sandbox を壊れたとみなさず、消しも眠らせもしない。 */
  drain(): void {
    this.#draining = true;
  }

  close(_context: Context): Promise<void> {
    this.#draining = true;
    for (const entry of this.#heavy.values()) entry.connection.close();
    this.#heavy.clear();
    this.#unsettled.clear();
    this.#light.clear();
    return Promise.resolve();
  }
}

/** 壊れた理由の短い文。ツールの結果の誤りは文字列のこともある。 */
const reasonOf = (failure: unknown): string => (failure instanceof Error ? failure.message : String(failure)).replace(/\s+/g, " ").slice(0, 300);
