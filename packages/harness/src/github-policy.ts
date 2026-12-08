import { QUARANTINE_LABEL, type Role } from "@formica/core";

/**
 * 認証の proxy が、役割の代わりに GitHub に書く前に確かめる決まり。formica は一つの GitHub App で動かせ、そのときは GitHub の上で
 * どの役割も同じ App として書く。役割は合図のラベルと印のコメントを、書き手の login で見分けていたので、App が一つでも
 * その見分けが崩れないよう、合図を出せるのはその合図の持ち主の役割だけにする。役割の process は鍵を持たないので、process の中の
 * 確かめを迂回しても、この決まりは迂回できない。
 */

/** formica の合図のラベルと、それを付けてよい役割。extensions/github.ts の SIGNAL_OWNERS と同じ。 */
export const LABEL_OWNERS: Readonly<Record<string, readonly Role[]>> = {
  "formica:triaged": ["triage"],
  "formica:ready": ["pm"],
  "formica:planned": ["planner"],
  "formica:scenarios": ["qa"],
  "formica:blocked": ["pm"],
  "formica:gave-up": ["pm"],
  "formica:low-confidence": ["planner"],
  // builder が Issue を持つ印。GitHub は App の bot を Issue に割り当てられないので、割り当ての代わりにこれで持つ。
  "formica:held": ["builder"],
  // triage が formica 自身の不具合の Issue に付ける。合図ではない。
  "formica:bug": ["triage"],
  // 緊急の Issue の印。triage が付ける。人は自分の名で付ける。
  "formica:urgent": ["triage"],
  // 人が respond で付ける隔離の印。どの役割も付けも外しもできない。外せると、隔離した PR に auto-merge をまた付けられる。
  [QUARANTINE_LABEL]: [],
};

/** 外すときに持ち主のほかに許す役割。PM は spec を直したら planner の low-confidence を外し、動かない Issue の held を外す。 */
const REMOVERS: Readonly<Record<string, readonly Role[]>> = {
  "formica:low-confidence": ["pm"],
  // PM は動かない Issue から builder を降ろす。
  "formica:held": ["pm"],
  // PM は builder が取る前の Issue の spec を書き直したとき、計画とシナリオを立て直させる。
  "formica:planned": ["pm"],
  "formica:scenarios": ["pm"],
};

/** 印のコメントと、それを書いてよい役割。 */
export const MARK_OWNERS: Readonly<Record<string, readonly Role[]>> = {
  spec: ["pm"],
  "waiting-harness": ["pm"],
  "pm-changes": ["pm"],
  plan: ["planner"],
  scenarios: ["qa"],
  pushed: ["builder"],
  workpad: ["builder"],
  verified: ["builder"],
  evidence: ["builder"],
  incidents: ["triage"],
  "harness-improved": ["outer", "meta"],
  // 変更の範囲を狭める決め事は、人だけが書く。どの役割も書けない。
  scope: [],
  "changes-requested": ["judge"],
  approved: ["judge"],
  "needs-human": ["judge"],
  "needs-codeowners": ["judge"],
  "judge-limit": ["judge"],
  // 結果を書けないまま同じ head の採点や rig の試しを諦めた印。
  "judge-gave-up": ["judge"],
  "fixed-try-gave-up": ["judge"],
  critique: ["judge"],
  "critique-end": ["judge"],
  // 人の固定層の PR の rig を流した head の印。同じ head を流し直さないために judge が読む。
  "fixed-layer-tried": ["judge"],
  // triage が formica 自身の不具合の Issue に付ける印。同じ不具合を二度立てないための指紋で、合図ではない。
  bug: ["triage"],
};

/** どの役割も書いてよい印。同じコメントを二度書かないための印で、合図ではない。 */
const ANY_ROLE_MARKS: ReadonlySet<string> = new Set(["once"]);

const MARK = /<!--\s*formica:([a-z-]+)/g;

/** 本文の印のうち、この役割が書いてはいけないもの。知らない印も書かせない。 */
export function forbiddenMarks(role: Role, text: string): string[] {
  return [...text.matchAll(MARK)].map((m) => m[1]!).filter((mark) => !ANY_ROLE_MARKS.has(mark) && !(MARK_OWNERS[mark] ?? []).includes(role));
}

function labelsOf(body: string): string[] {
  try {
    const parsed = JSON.parse(body) as unknown;
    if (Array.isArray(parsed)) return parsed.filter((l): l is string => typeof l === "string");
    const labels = (parsed as { labels?: unknown }).labels;
    if (!Array.isArray(labels)) return [];
    return labels.map((l) => (typeof l === "string" ? l : typeof (l as { name?: unknown }).name === "string" ? (l as { name: string }).name : "")).filter((l) => l !== "");
  } catch {
    return [];
  }
}

const label = (role: Role, name: string, removing = false) => {
  const key = name.toLowerCase();
  const owners = LABEL_OWNERS[key];
  if (owners === undefined) return key.startsWith("formica:") ? `${name} is not a label formica gives` : undefined;
  if (owners.includes(role) || (removing && (REMOVERS[key] ?? []).includes(role))) return undefined;
  return owners.length === 0 ? `only a person gives or removes ${name}` : `only ${owners.join(" or ")} gives ${name}`;
};

/**
 * REST と GraphQL の書き込みが、名乗った役割に許されているか。許されなければ断る理由を返す。読み取りは確かめない。
 * path は /repos/<owner>/<repo>/... の形で、proxy の /github を外したもの。
 */
export function githubWriteRefusal(role: Role, method: string, path: string, body: string): string | undefined {
  const verb = method.toUpperCase();
  if (verb === "GET" || verb === "HEAD") return undefined;
  const marks = forbiddenMarks(role, body);
  if (marks.length > 0) return `the ${role} role may not write the mark ${marks.join(", ")}`;
  const p = path.split("?")[0]!;
  if (p === "/graphql") {
    // 読み取りの query はどの役割にも許す。書き込みの mutation は、builder が自分の PR に付ける auto-merge だけ。
    const query = (() => {
      try {
        const query = (JSON.parse(body) as { query?: unknown }).query;
        return typeof query === "string" ? query : "";
      } catch {
        return "";
      }
    })();
    if (!/^\s*mutation\b/.test(query)) return /\bmutation\b/.test(query) ? "a GraphQL mutation must be the whole request" : undefined;
    const names = [...query.matchAll(/\b([a-zA-Z]+)\s*\(\s*input\s*:/g)].map((m) => m[1]);
    if (names.length === 1 && names[0] === "enablePullRequestAutoMerge" && (role === "builder" || role === "meta")) return undefined;
    return `the ${role} role may not run that GraphQL mutation`;
  }
  const labels = /^\/repos\/[^/]+\/[^/]+\/issues\/\d+\/labels(?:\/(.+))?$/.exec(p);
  if (labels !== null) {
    const names = labels[1] !== undefined ? [decodeURIComponent(labels[1])] : labelsOf(body);
    // 全部を置き換える PUT と、全部を外す DELETE は、ほかの役割の合図も消すので、どの役割にも許さない。
    if (labels[1] === undefined && verb !== "POST") return "replacing or clearing every label would remove other roles' signals";
    for (const name of names) {
      const refused = label(role, name, verb === "DELETE");
      if (refused !== undefined) return refused;
    }
    return undefined;
  }
  // Issue を作るときと書き換えるときのラベルも、同じ決まりで見る。
  if (/^\/repos\/[^/]+\/[^/]+\/issues(?:\/\d+)?$/.test(p)) {
    // 書き換えで labels を渡すと全部を置き換え、ほかの役割の合図を消すので、どの役割にも許さない。
    if (verb === "PATCH" && /"labels"\s*:/.test(body)) return "replacing every label would remove other roles' signals";
    for (const name of labelsOf(body)) {
      const refused = label(role, name);
      if (refused !== undefined) return refused;
    }
    return undefined;
  }
  if (/^\/repos\/[^/]+\/[^/]+\/pulls\/\d+\/reviews(?:\/\d+(?:\/events)?)?$/.test(p)) return role === "judge" ? undefined : "only judge reviews pull requests";
  if (/^\/repos\/[^/]+\/[^/]+\/statuses\/[0-9a-f]{7,40}$/.test(p)) return role === "judge" ? undefined : "only judge writes commit statuses";
  if (/^\/repos\/[^/]+\/[^/]+\/pulls$/.test(p)) return role === "builder" || role === "meta" ? undefined : "only builder opens pull requests";
  if (/^\/repos\/[^/]+\/[^/]+\/pulls\/\d+\/merge$/.test(p)) return "pull requests are merged by the ruleset, not by a role";
  // PR の本文を書き換えるのは、PR を開いた builder と Meta だけ。judge が本文を書き換えると、何を確かめた PR かの説明が変わる。
  if (/^\/repos\/[^/]+\/[^/]+\/pulls\/\d+$/.test(p)) return role === "builder" || role === "meta" ? undefined : "only builder edits pull requests";
  if (/^\/repos\/[^/]+\/[^/]+\/git\/refs/.test(p) || /^\/repos\/[^/]+\/[^/]+\/contents\//.test(p)) return "branches change only through git push";
  return undefined;
}

/** git の receive-pack の要求が書き換える ref。pkt-line の頭の命令だけを読む。 */
export function pushedRefs(body: Buffer): string[] {
  return pushedCommands(body).map((c) => c.ref);
}

/** receive-pack の命令。前の commit と新しい commit と ref。監査の記録に、どの commit を push したかを残す。 */
export function pushedCommands(body: Buffer): { readonly old: string; readonly new: string; readonly ref: string }[] {
  const commands: { old: string; new: string; ref: string }[] = [];
  let at = 0;
  while (at + 4 <= body.length) {
    const size = Number.parseInt(body.subarray(at, at + 4).toString("ascii"), 16);
    if (!Number.isFinite(size) || size === 0) break;
    const line = body.subarray(at + 4, at + size).toString("utf8").split("\0")[0]!.trim();
    const [old, next, ref] = line.split(" ");
    if (ref !== undefined) commands.push({ old: old!, new: next!, ref });
    at += size;
  }
  return commands;
}

/** REST の道が名指すリポジトリ。/repos/<owner>/<repo>/... の形でなければ undefined。 */
export function repoOfGitHubPath(path: string): string | undefined {
  const match = /^\/repos\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/|$)/.exec(path.split("?")[0]!);
  return match === null ? undefined : `${match[1]}/${match[2]}`;
}

/** git の smart HTTP の道が名指すリポジトリ。/<owner>/<repo>.git/... の形。 */
export function repoOfGitPath(path: string): string | undefined {
  const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/|$)/.exec(path.split("?")[0]!);
  return match === null ? undefined : `${match[1]}/${match[2]}`;
}

/** GraphQL の本文の query。読めなければ空。 */
function graphqlQuery(body: string): string {
  try {
    const query = (JSON.parse(body) as { query?: unknown }).query;
    return typeof query === "string" ? query : "";
  } catch {
    return "";
  }
}

/**
 * GitHub への要求が書き込みか。GraphQL は POST で読むので、mutation を含むものだけを書き込みとみなす。停止スイッチと取り消しと
 * 監査の記録は、これで書き込みを見分ける。
 */
export function isGitHubWrite(method: string, path: string, body: string): boolean {
  const verb = method.toUpperCase();
  if (verb === "GET" || verb === "HEAD") return false;
  if (path.split("?")[0] === "/graphql") return /\bmutation\b/.test(graphqlQuery(body));
  return true;
}

/** auto-merge を付ける mutation が名指す PR の node ID。変数で渡しても、query に書き込んでも読む。 */
export function autoMergeTarget(body: string): string | undefined {
  const query = graphqlQuery(body);
  if (!/\benablePullRequestAutoMerge\b/.test(query)) return undefined;
  const match = /pullRequestId\s*:\s*(?:"([^"]+)"|\$([A-Za-z_][A-Za-z0-9_]*))/.exec(query);
  if (match === null) return undefined;
  if (match[1] !== undefined) return match[1];
  try {
    const value = ((JSON.parse(body) as { variables?: Record<string, unknown> }).variables ?? {})[match[2]!];
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** git の push が許されているか。push できるのは builder と Meta だけで、formica/ の branch だけ。 */
export function pushRefusal(role: Role, body: Buffer): string | undefined {
  if (role !== "builder" && role !== "meta") return `the ${role} role does not push`;
  // pack が http.postBuffer より大きいと、git は先に flush の pkt-line だけの要求で、名乗りが通るかを確かめる。ref を一つも
  // 書き換えないので通す。断ると、大きな push はどれも始まらない。
  if (body.toString("ascii") === "0000") return undefined;
  const refs = pushedRefs(body);
  if (refs.length === 0) return "the push names no branch";
  const outside = refs.find((ref) => !/^refs\/heads\/formica\/[A-Za-z0-9._/-]+$/.test(ref) || ref.includes(".."));
  return outside === undefined ? undefined : `${role} pushes only formica/ branches, not ${outside}`;
}
