/** リポジトリごとに学んだことを残す場所。builder の run が終わっても、次の task の run で呼び出せる。 */
export interface MemoryStore {
  retain(note: { readonly repo: string; readonly note: string; readonly sourceSession: string }): Promise<void>;
  /** 新しいものから返す。query があれば、その語を含むものだけ。 */
  recall(repo: string, query: string | undefined, limit: number): Promise<readonly { note: string; at: string }[]>;
}
