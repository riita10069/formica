/**
 * rig。製品ごとに後から注入する部分で、固定層に属する。formica の本体は rig の中身を知らないので、
 * 作るソフトウェアの種類に依存しない。builder や Outer Loop が書き換えられると judge に見えるものを都合よく減らせるので、
 * どのループからも書けない場所から読む。
 */
export interface RigManifest {
  readonly name: string;
  /** toolchain の入った SandboxWarmPool の名前。 */
  readonly pool: string;
  /** 新しい sandbox で一度だけ流す、toolchain と依存を入れる command。 */
  readonly setup: readonly string[];
  /**
   * Ralph の onYield と afterRun が流す確かめ。level が unit のものは単体テストと型検査で、周りの部品が無くても流れる。integration の
   * ものは services を起動したうえで、本物の DB や queue につないで流す。timeoutSeconds を書かなければ六百秒で止める。
   */
  readonly checks: readonly RigCheck[];
  /**
   * 固定層の playbooks/<owner>__<repo>/ の下から sandbox に入れる file。結合テストや E2E の script、テストのデータ、手作業のテストの
   * 手順書を置く。sandbox の中では FORMICA_PLAYBOOK の下に同じ path で置かれ、確かめと probe から使える。builder は sandbox の中の
   * 写しを書き換えられるが、judge は自分の新しい sandbox に固定層から入れ直すので、書き換えても判定は変わらない。
   */
  readonly files?: readonly string[];
  /**
   * 探索のテストの charter。builder と judge がブラウザや probe で製品を歩き回り、確かめた結果をスクショと一緒に記録する。台本の
   * 無い確かめで、playbook の手順が拾わない崩れや使いにくさを見つける。手作業のテストの手順書も、file を指して charter にする。
   */
  readonly explore?: readonly Charter[];
  /** harness が固定層から読んで埋める files と charter の file の中身。rig の file には書かない。 */
  readonly assets?: Readonly<Record<string, string>>;
  /**
   * 製品と、製品が頼る周りの部品に渡す環境変数。秘密は置かない。sandbox には秘密を入れないので、DB のパスワードのような値も、sandbox の
   * 中でだけ使う使い捨ての値にする。
   */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * 製品より先に sandbox の中で起動する周りの部品。DB、queue、外部サービスの twin など。製品を本物と同じ形でつないで、端から端まで
   * 動かすために置く。順に起動し、それぞれの ready が通るまで待つ。
   */
  readonly services?: readonly Launch[];
  /** 製品を起動する command。builder と judge が動作確認の前に流し、コードが変わっていれば起動し直す。 */
  readonly launch?: Launch;
  /** judge が製品を観察するための道具。 */
  readonly probes: readonly Probe[];
  /**
   * 動作確認の手順。builder は製品を起動して、この手順がすべて通るまで仕上げてから PR を出す。judge も、壊れていないかの最終確認で
   * 同じ手順を流す。holdout の scenario と違い builder に見える。固定層にあるので、builder も Outer Loop も手順を減らせない。
   */
  readonly playbook?: readonly PlaybookStep[];
}

/**
 * 確かめ、動作確認の手順、charter が当てはまるかを決める command。sandbox の作業ツリーで rig の env を付けて流し、0 で終われば
 * 当てはまる。書かなければいつも当てはまる。まだ作っていない機能の確かめを、その機能ができるまで求めないために使う。
 * たとえば `test -f web/package.json` と書けば、画面を足す Issue より前の Issue は、画面の確かめを求められない。
 */
export interface Applies {
  readonly when?: string;
}

export interface RigCheck extends Applies {
  readonly name: string;
  readonly command: string;
  readonly level?: "unit" | "integration";
  readonly timeoutSeconds?: number;
}

/** 探索のテストの一つ。goal と lookFor は、何を確かめれば通ったと言えるかを人間の言葉で書く。 */
export interface Charter extends Applies {
  readonly name: string;
  /** 確かめたいこと。 */
  readonly goal: string;
  /** 始める画面の path や、使う probe。 */
  readonly start?: string;
  /** 手作業のテストの手順。順に、利用者がする操作として書く。 */
  readonly steps?: readonly string[];
  /** 見つけたら落ちとする崩れ。 */
  readonly lookFor?: readonly string[];
  /** 手順書の file。files と同じ置き場からの path。 */
  readonly file?: string;
  /** 少なくとも撮るスクショの数。既定は一枚。 */
  readonly screenshots?: number;
  /**
   * この charter が確かめる画面や振る舞いにかかわるファイルの glob。書けば、変えたファイルが一つでも当たるときだけ歩く。builder は
   * その作業で変えたファイル、judge は PR が変えたファイルで決める。書かなければ、when が当てはまる限りいつも歩く。
   */
  readonly touches?: readonly string[];
}

/** ブラウザの一つの操作。sandbox の中のブラウザに、そのまま渡す。 */
export interface BrowserStep {
  readonly action: (typeof BROWSER_ACTIONS)[number];
  readonly url?: string;
  readonly ref?: number;
  readonly selector?: string;
  readonly text?: string;
  readonly label?: string;
  readonly value?: string;
  readonly key?: string;
  readonly name?: string;
  readonly fullPage?: boolean;
  readonly ms?: number;
  /** open で、この言葉の設定 (en-US や ja-JP) のブラウザで開く。 */
  readonly locale?: string;
  /** open で、明るい色か暗い色の設定のブラウザで開く。 */
  readonly colorScheme?: "light" | "dark";
}

export const BROWSER_ACTIONS = ["open", "snapshot", "click", "fill", "press", "select", "check", "hover", "wait", "screenshot", "back", "reload", "console", "close"] as const;

/** sandbox の中で動かし続ける process。ready は通れば 0 で終わる command。 */
export interface Launch {
  readonly name?: string;
  readonly command: string;
  readonly ready?: string;
  readonly timeoutSeconds?: number;
}

export interface PlaybookStep extends Applies {
  readonly name: string;
  /** charter の touches と同じ。変えたファイルが一つでも当たるときだけ流す。書かなければいつも流す。 */
  readonly touches?: readonly string[];
  /** 流す probe の名前。 */
  readonly probe: string;
  /** exec の probe では {0}、{1} に入る値。http の probe では [path, method, body] で、method の既定は GET。browser の probe では [path]。 */
  readonly args?: readonly string[];
  /** browser の probe で、ページを開いたあとに順に流す操作。 */
  readonly actions?: readonly BrowserStep[];
  /** browser の probe で、手順の終わりに撮るスクショの名前。証拠として残る。 */
  readonly screenshot?: string;
  /**
   * contains は exec と http では出力に、browser では操作のあとのページの文章に含まれること。noConsoleErrors は browser で、console の
   * 誤りとページの例外と落ちた要求が一つも無いこと。
   */
  readonly expect: { readonly exitCode?: number; readonly failed?: boolean; readonly status?: number; readonly contains?: string; readonly noConsoleErrors?: boolean };
}

/** probe の一回の上限の秒数。書かなければ三十秒。E2E の script のように長く流れる probe は長くする。 */
/**
 * description は、probe が何を見て何を用意するかの人の言葉。QA と judge は probe の一覧でコマンドしか見られず、slidev-spot の
 * #79 の QA は、OAuth の token で CLI を走らせる cli の probe を、そうでないものと読み違えた。
 */
type ProbeLimit = { readonly timeoutSeconds?: number; readonly description?: string };

export type Probe = ProbeLimit &
  (
    | {
        readonly name: string;
        readonly kind: "exec";
        /** {0}、{1} が scenario の step から取った値に置き換わる。値は shell の引用をして渡す。 */
        readonly command: string;
      }
    | { readonly name: string; readonly kind: "http"; readonly baseUrl: string }
    /** sandbox の中のブラウザで、起動した製品の画面を開いて操作する。 */
    | { readonly name: string; readonly kind: "browser"; readonly baseUrl: string }
  );

/**
 * probe が使う引数の数。exec は command の {0}、{1} の数だけを使い、足りない値は空の引数になって別の command になる。
 * http は [path, method, body]、browser は [path] までを使い、どれも書かなくてよい。
 */
export function probeArity(probe: Probe): { readonly min: number; readonly max: number } {
  if (probe.kind === "http") return { min: 0, max: 3 };
  if (probe.kind === "browser") return { min: 0, max: 1 };
  const indexes = [...probe.command.matchAll(/\{(\d+)\}/g)].map((m) => Number(m[1]));
  const n = indexes.length === 0 ? 0 : Math.max(...indexes) + 1;
  // {*} は {0}、{1} のあとに残った引数を、一つずつ引用して並べる。CLI の command と、その引数をまとめて渡せる。
  return { min: n, max: probe.command.includes("{*}") ? Number.POSITIVE_INFINITY : n };
}

/**
 * QA に見せる probe の説明。名前だけでは probe が何を観察するかが分からず、ほかの命令を走らせる probe に step を当ててしまう。
 * probe は固定層の rig にあり、scenario の値を含まないので、command をそのまま見せてよい。
 */
export function describeProbe(probe: Probe): string {
  const described = describeProbeShape(probe);
  return typeof probe.description === "string" && probe.description.trim() !== "" ? `${described}. ${probe.description.trim()}` : described;
}

function describeProbeShape(probe: Probe): string {
  if (probe.kind === "http") return `${probe.name} (http): sends a request to the launched product at ${probe.baseUrl}; args are [path, method, body], method defaults to GET`;
  if (probe.kind === "browser") return `${probe.name} (browser): opens the launched product at ${probe.baseUrl} in a browser; args are [path]`;
  const { min, max } = probeArity(probe);
  if (max === Number.POSITIVE_INFINITY) {
    return `${probe.name} (exec): runs \`${probe.command}\` in the repository; needs at least ${min} argument(s) for {0}, {1}, and passes every further argument separately in place of {*}, so give a command and its arguments as separate args`;
  }
  return `${probe.name} (exec): runs \`${probe.command}\` in the repository; needs ${max} argument(s), which fill {0}, {1} in order`;
}

/** ファイルの path が glob に当たるか。`**` はディレクトリをまたぎ、`*` と `?` は一つのディレクトリの中だけに当たる。 */
export function matchesGlob(path: string, glob: string): boolean {
  let pattern = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      const slash = glob[i + 2] === "/";
      pattern += slash ? "(?:.*/)?" : ".*";
      i += slash ? 2 : 1;
    } else if (c === "*") pattern += "[^/]*";
    else if (c === "?") pattern += "[^/]";
    else pattern += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${pattern}$`).test(path);
}

/**
 * 変えたファイルにかかわる手順と charter。touches の無いものはいつも残す。touches のあるものは、変えたファイルが一つでも
 * 当たるときだけ残し、外したものは理由を添えて返す。画面に触れない変更のたびに全部の charter を歩くと、それだけで一つの Issue に
 * 一時間を使う。
 */
export function touchedBy<T extends { readonly name: string; readonly touches?: readonly string[] }>(list: readonly T[], changed: readonly string[], kind: string): { readonly kept: T[]; readonly skipped: string[] } {
  const kept: T[] = [];
  const skipped: string[] = [];
  for (const entry of list) {
    if (entry.touches === undefined || entry.touches.length === 0 || changed.some((file) => entry.touches!.some((glob) => matchesGlob(file, glob)))) kept.push(entry);
    else skipped.push(`${kind} ${entry.name} (touches none of the changed files: ${entry.touches.join(", ")})`);
  }
  return { kept, skipped };
}

/** 変えたファイルにかかわる playbook の手順と charter だけを残した rig。外したものは理由を添えて返す。 */
export function touchedRig(rig: RigManifest, changed: readonly string[]): { readonly rig: RigManifest; readonly skipped: string[] } {
  const playbook = rig.playbook === undefined ? undefined : touchedBy(rig.playbook, changed, "playbook step");
  const explore = rig.explore === undefined ? undefined : touchedBy(rig.explore, changed, "charter");
  return {
    rig: { ...rig, ...(playbook === undefined ? {} : { playbook: playbook.kept }), ...(explore === undefined ? {} : { explore: explore.kept }) },
    skipped: [...(playbook?.skipped ?? []), ...(explore?.skipped ?? [])],
  };
}

/**
 * rig の command が $FORMICA_PLAYBOOK の下から読むのに、files に無い playbook の file。sandbox に入るのは files に書いた file だけで、
 * 書き忘れた script は builder の sandbox でも judge の sandbox でも見つからない。slidev-spot の publish の probe はそれで動かなかった。
 * 名指したのがディレクトリなら、その下の file が一つでも files にあればよい。
 */
export function unlistedPlaybookFiles(rig: Pick<RigManifest, "setup" | "checks" | "services" | "launch" | "probes" | "files">): string[] {
  const commands = [
    ...rig.setup,
    ...rig.checks.map((c) => c.command),
    ...(rig.services ?? []).flatMap((s) => [s.command, s.ready ?? ""]),
    ...(rig.launch === undefined ? [] : [rig.launch.command, rig.launch.ready ?? ""]),
    ...rig.probes.flatMap((p) => (p.kind === "exec" ? [p.command] : [])),
  ];
  const files = rig.files ?? [];
  const named = new Set(commands.flatMap((c) => [...c.matchAll(/\$\{?FORMICA_PLAYBOOK\}?\/([A-Za-z0-9._/-]+)/g)].map((m) => m[1]!.replace(/\/+$/, ""))));
  return [...named].filter((path) => !files.includes(path) && !files.some((f) => f.startsWith(`${path}/`))).sort();
}

/**
 * exec の probe の command に引数を入れる。{0}、{1} にはその位置の引数を、{*} には残りの引数を、どれも一つずつ shell の引用を
 * して入れる。引数が一つの引用にまとまると、CLI は「add milk」を一つの command と読む。
 */
export function execCommand(command: string, args: readonly string[], quote: (value: string) => string): string {
  const indexes = [...command.matchAll(/\{(\d+)\}/g)].map((m) => Number(m[1]));
  const rest = args.slice(indexes.length === 0 ? 0 : Math.max(...indexes) + 1);
  // 一度に置き換える。先に {0} を入れてから {*} を探すと、引数の中の {*} まで置き換え、引用が崩れて引数が command になる。
  return command.replace(/\{(\d+|\*)\}/g, (_m, i: string) => (i === "*" ? rest.map(quote).join(" ") : quote(args[Number(i)] ?? "")));
}

/**
 * step definition が probe に渡す引数が足りなければ、その理由を返す。args を書かなければ、正規表現の捕獲が引数になる。
 * 足りない値は空の引数になって別の command を走らせるので断る。余った値は probe が使わず、judge は捕獲を expect の $2 などにも
 * 使うので、多いことは断らない。
 */
export function stepArgsProblem(probe: Probe, pattern: string, args: readonly string[] | undefined): string | undefined {
  const groups = new RegExp(`${pattern}|`).exec("")!.length - 1;
  const count = args?.length ?? groups;
  // args の $N が、正規表現に無い捕獲を指していれば、judge はそこを空の値で埋め、別の command を走らせる。
  for (const arg of args ?? []) {
    for (const match of arg.matchAll(/\$(\d+)/g)) {
      if (Number(match[1]) < 1 || Number(match[1]) > groups) return `The step's args use ${match[0]}, but its pattern captures ${groups} value(s).`;
    }
  }
  const { min } = probeArity(probe);
  if (count < min) {
    return `The ${probe.name} probe needs ${min} argument(s), but this step passes ${count}. Capture them in the pattern, or give args such as ["$1"] or fixed values.`;
  }
  return undefined;
}

const PLAYBOOK_FILE = /^[A-Za-z0-9_][A-Za-z0-9_./-]{0,200}$/;

export function parseRigManifest(value: unknown): RigManifest {
  const rig = value as Partial<RigManifest>;
  if (typeof rig.name !== "string" || typeof rig.pool !== "string") throw new Error("rig needs a name and a pool");
  if (!Array.isArray(rig.setup) || !Array.isArray(rig.checks) || !Array.isArray(rig.probes)) {
    throw new Error("rig needs setup, checks and probes");
  }
  const entries = [...(rig.checks as readonly Applies[]), ...(rig.playbook ?? []), ...(rig.explore ?? [])] as readonly (Applies & { readonly name?: unknown })[];
  for (const entry of entries) {
    if (entry.when !== undefined && (typeof entry.when !== "string" || entry.when.trim() === "")) throw new Error(`rig entry ${String(entry.name)} has an empty when`);
  }
  for (const check of rig.checks as readonly RigCheck[]) {
    const t = check.timeoutSeconds;
    if (t !== undefined && !(Number.isInteger(t) && t > 0 && t <= 3600)) throw new Error(`rig check ${check.name} needs a timeoutSeconds from 1 to 3600`);
    if (check.level !== undefined && check.level !== "unit" && check.level !== "integration") throw new Error(`rig check ${check.name} has an unknown level ${String(check.level)}`);
  }
  for (const file of rig.files ?? []) {
    if (!PLAYBOOK_FILE.test(file) || file.split("/").includes("..")) throw new Error(`rig file ${file} must be a relative path inside the playbook`);
  }
  const names = new Set<string>();
  for (const charter of rig.explore ?? []) {
    if (typeof charter.name !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(charter.name)) throw new Error(`rig charter ${String(charter.name)} needs a lower-case name`);
    if (names.has(charter.name)) throw new Error(`rig charter ${charter.name} appears twice`);
    names.add(charter.name);
    if (typeof charter.goal !== "string" || charter.goal.trim() === "") throw new Error(`rig charter ${charter.name} needs a goal`);
    if (charter.file !== undefined && !(rig.files ?? []).includes(charter.file)) throw new Error(`rig charter ${charter.name} reads ${charter.file}, which is not in files`);
  }
  for (const probe of rig.probes as readonly Probe[]) {
    const t = probe.timeoutSeconds;
    if (t !== undefined && !(Number.isInteger(t) && t > 0 && t <= 1800)) throw new Error(`rig probe ${probe.name} needs a timeoutSeconds from 1 to 1800`);
    if (probe.description !== undefined && typeof probe.description !== "string") throw new Error(`rig probe ${probe.name} needs a description that is text`);
  }
  for (const step of rig.playbook ?? []) {
    for (const action of step.actions ?? []) {
      if (!(BROWSER_ACTIONS as readonly string[]).includes(action.action)) throw new Error(`the playbook step ${step.name} has an unknown browser action ${String(action.action)}`);
    }
    const probe = (rig.probes as readonly Probe[]).find((p) => p.name === step.probe);
    if (step.actions !== undefined && probe !== undefined && probe.kind !== "browser") throw new Error(`the playbook step ${step.name} has browser actions but its probe ${probe.name} is not a browser`);
  }
  for (const [i, service] of (rig.services ?? []).entries()) {
    if (typeof service.command !== "string" || service.command === "") throw new Error(`rig service ${i} needs a command`);
    if (service.name !== undefined && !/^[a-z][a-z0-9_-]*$/.test(service.name)) throw new Error(`rig service ${i} has a bad name`);
  }
  for (const key of Object.keys(rig.env ?? {})) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) throw new Error(`rig env ${key} is not an environment variable name`);
  }
  for (const step of rig.playbook ?? []) {
    if (!(rig.probes as readonly Probe[]).some((p) => p.name === step.probe)) throw new Error(`the playbook step ${step.name} names an unknown probe ${step.probe}`);
  }
  return rig as RigManifest;
}
