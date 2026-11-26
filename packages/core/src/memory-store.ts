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
  // base64 に見える長い並び。16 進だけの並びは git の commit SHA や digest なので外す。外さないと、版を名指した不具合の報告も、
  // commit を書いた手順も、秘密を含むとして断られる。
  /\b(?![0-9a-fA-F]+(?![A-Za-z0-9+/]))[A-Za-z0-9+/]{40,}={0,2}\b/,
];

export function looksLikeSecret(text: string): boolean {
  return SECRET_SHAPES.some((shape) => shape.test(text));
}
