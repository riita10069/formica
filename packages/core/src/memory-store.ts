/** リポジトリごとに学んだことを残す場所。builder の run が終わっても、次の task の run で呼び出せる。 */
export interface MemoryStore {
  retain(note: { readonly repo: string; readonly note: string; readonly sourceSession: string }): Promise<void>;
  /** 新しいものから返す。query があれば、その語を含むものだけ。 */
  recall(repo: string, query: string | undefined, limit: number): Promise<readonly { note: string; at: string }[]>;
  /**
   * 覚え書きを整理する。同じ文の覚え書きは新しいものだけを残し、maxAgeDays より古いものは退かせる。退かせた覚え書きは recall に
   * 出ないが、消さずに残す。Devin の Dreaming に倣い、使われなくなった古い覚え書きで run を迷わせない。
   */
  consolidate?(repo: string, options: { readonly maxAgeDays: number }): Promise<{ readonly retired: number }>;
}

/** 覚え書きに残してはいけない、秘密に見える文字列。トークンや鍵は覚え書きを読むほかの run に渡り、消えずに残る。 */
const SECRET_SHAPES = [
  /AKIA[0-9A-Z]{16}/,
  /\b(ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /xox[abprs]-[A-Za-z0-9-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S{8,}/i,
];

/**
 * base64 に見える長い並び。乱数から作った鍵は、大文字と小文字と数字がどれも混ざる。16 進だけの並びは commit SHA や digest なので
 * 外す。URL やファイルのパスに見える並びも外す。外さないと、commit の URL や深いパスを書いた報告と覚え書きが、秘密を含むとして
 * 断られる。
 */
const BASE64_RUN = /[A-Za-z0-9+/]{40,}={0,2}/g;
const looksRandom = (run: string): boolean => {
  const body = run.replace(/=+$/, "");
  if (/^[0-9a-fA-F]+$/.test(body)) return false;
  if (!/[0-9]/.test(body) || !/[a-z]/.test(body) || !/[A-Z]/.test(body)) return false;
  // パスと URL は三つ以上の部分に分かれ、どの部分も名前らしく (16 進だけか、英字で始まり数字が少ない)、半分以上が小文字だけの
  // 部分になる。乱数から作った鍵を / で区切った部分は大文字と小文字が混ざり、小文字だけの部分をまず持たない。OAuth2 や S3 を
  // 含むパスも、これでパスとみなす。
  const parts = body.split("/").filter((p) => p !== "");
  const nameLike = (p: string) => /^[0-9a-fA-F]+$/.test(p) || (/^[A-Za-z]/.test(p) && (p.match(/[0-9]/g)?.length ?? 0) <= 4);
  // 16 進だけの部分 (commit の SHA) も、乱数の鍵には現れないので、小文字の部分と同じく数える。大文字の org や PascalCase の
  // ディレクトリを含む commit や blob の URL も、これでパスとみなす。
  const lower = parts.filter((p) => /^[a-z][a-z0-9-]{1,}$/.test(p) || /^[0-9a-f]{7,}$/.test(p)).length;
  if (parts.length >= 3 && parts.every(nameLike) && lower * 2 >= parts.length) return false;
  return true;
};

export function looksLikeSecret(text: string): boolean {
  return SECRET_SHAPES.some((shape) => shape.test(text)) || [...text.matchAll(BASE64_RUN)].some((m) => looksRandom(m[0]));
}
