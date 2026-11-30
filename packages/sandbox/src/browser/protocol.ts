// sandbox の中のブラウザに送る操作と、その答え。harness の browser の道具と、rig の browser の probe が同じ形を使う。
import { createHash } from "node:crypto";

/**
 * ブラウザの状態の置き場。作業ツリーごとに一つで、同じ sandbox のほかの作業ツリーのブラウザと取り違えない。scope を渡すと、
 * 同じ作業ツリーでも別のブラウザになる。subagent の子の会話は、それぞれ自分のブラウザで charter を並べて歩く。
 */
export const browserDir = (cwd: string, scope?: string): string =>
  `/tmp/formica-browser/${createHash("sha256").update(cwd).digest("hex").slice(0, 16)}${scope === undefined || scope === "" ? "" : `-${scope.replace(/[^A-Za-z0-9_-]/g, "")}`}`;

/** 一つの操作。ref は snapshot が要素に振った番号で、selector と text より先に使う。 */
export interface BrowserAction {
  readonly action:
    | "open"
    | "snapshot"
    | "click"
    | "fill"
    | "press"
    | "select"
    | "check"
    | "hover"
    | "wait"
    | "screenshot"
    | "back"
    | "reload"
    | "console"
    | "close";
  /** open の URL。/ で始まれば、渡した base の URL からの path として読む。 */
  readonly url?: string;
  readonly ref?: number;
  readonly selector?: string;
  /** click では見えている文字で要素を選び、wait ではこの文字が出るまで待つ。 */
  readonly text?: string;
  /** fill では入力欄の label で要素を選ぶ。 */
  readonly label?: string;
  readonly value?: string;
  readonly key?: string;
  /** screenshot の名前。英数字と - と _ だけ。 */
  readonly name?: string;
  readonly fullPage?: boolean;
  readonly ms?: number;
  /** open で、この言葉の設定 (en-US や ja-JP) のブラウザで開く。変えると、新しい context で開き直す。 */
  readonly locale?: string;
  /** open で、明るい色か暗い色の設定のブラウザで開く。変えると、新しい context で開き直す。 */
  readonly colorScheme?: "light" | "dark";
}

/** ページの中で操作できる要素。 */
export interface PageElement {
  readonly ref: number;
  readonly tag: string;
  readonly role?: string;
  readonly name: string;
  readonly type?: string;
  readonly value?: string;
  readonly disabled?: boolean;
}

/** 操作のあとのページ。モデルが次の操作を選べる分だけを返す。 */
export interface PageSnapshot {
  readonly url: string;
  readonly title: string;
  readonly text: string;
  readonly elements: readonly PageElement[];
}

/** console の誤り、ページの例外、落ちた要求。動作の確認では、見た目が正しくてもこれが出ていれば疑う。 */
export interface PageProblems {
  readonly console: readonly string[];
  readonly errors: readonly string[];
  readonly failedRequests: readonly string[];
}

export interface BrowserReply {
  readonly ok: boolean;
  readonly error?: string;
  readonly page?: PageSnapshot;
  /** screenshot の置き場。sandbox の中の path。 */
  readonly screenshot?: string;
  /** 前の答えのあとに出た誤り。 */
  readonly problems: PageProblems;
}

/** 読み込んでよいページの host。sandbox の中の製品と、rig が書いた host だけ。 */
export function hostAllowed(url: string, extra: readonly string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol === "about:" || parsed.protocol === "data:" || parsed.protocol === "blob:") return true;
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || extra.includes(host);
}

export const SCREENSHOT_NAME = /^[A-Za-z0-9_-]{1,64}$/;
