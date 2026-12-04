import { AsyncLocalStorage } from "node:async_hooks";

/**
 * 今どの session の仕事をしているか。worker は session を開くときと動かすときに、その session の中で呼び出しを進める。GitHub と
 * Slack の client は呼ばれるたびにここを読み、認証の proxy にどの session の要求かを伝える。proxy はそれを監査の記録に残し、
 * 取り消された session の要求を断る。役割の部品に session の ID を引き回させずに済む。
 */
const scope = new AsyncLocalStorage<{ readonly sessionId: string }>();

export const SESSION_HEADER = "x-formica-session";
export const ISSUE_HEADER = "x-formica-issue";

/** session の ID として proxy に渡してよい形。頭や URL の道に入れても、別の意味に読まれない文字だけにする。 */
export const SESSION_ID = /^[A-Za-z0-9._:-]{1,200}$/;

export function inSession<T>(sessionId: string, run: () => T): T {
  return scope.run({ sessionId }, run);
}

export function currentSession(): string | undefined {
  return scope.getStore()?.sessionId;
}

/**
 * 作業の session の名前から Issue の番号を読む。作業の session は <役割>-<リポジトリ>-<番号>-<task> の名前で、役割の会話の
 * session の名前には番号が無い。
 */
export function issueOfSession(sessionId: string): number | undefined {
  const match = /-(\d+)-\d+$/.exec(sessionId);
  return match === null ? undefined : Number(match[1]);
}

/** 認証の proxy への要求に足す頭。session の外では何も足さない。 */
export function sessionHeaders(): Record<string, string> {
  const sessionId = currentSession();
  if (sessionId === undefined || !SESSION_ID.test(sessionId)) return {};
  const issue = issueOfSession(sessionId);
  return { [SESSION_HEADER]: sessionId, ...(issue === undefined ? {} : { [ISSUE_HEADER]: String(issue) }) };
}

/**
 * git の接続の base URL に session を入れる。git の要求には頭を足せないので、proxy の /s/<session>/git/... の道で伝える。
 * 読むたびに今の session で作るので、同じ接続を役割のどの session からも使える。
 */
export function sessionGitRemote<T extends { readonly baseUrl: string; readonly token: () => Promise<string> }>(git: T): T {
  const base = git.baseUrl.replace(/\/$/, "");
  return {
    ...git,
    get baseUrl() {
      const sessionId = currentSession();
      if (sessionId === undefined || !SESSION_ID.test(sessionId)) return base;
      const url = new URL(base);
      url.pathname = `/s/${sessionId}${url.pathname}`;
      return url.toString().replace(/\/$/, "");
    },
  };
}
