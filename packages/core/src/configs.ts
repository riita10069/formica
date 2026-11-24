import type { Role } from "./directory.ts";

/**
 * 役割の設定のうち、Outer Loop が書き換えてよいもの。どれもデータで、formica のコードではない。
 * planner と builder の prompt、skill、tool の設定だけで、固定層に属する judge と QA の prompt はここに入らない。
 */
export interface RoleConfig {
  readonly instructions: string;
  /** 名前付きの手順書。system prompt の節として足す。 */
  readonly skills: readonly { readonly name: string; readonly text: string }[];
  /** tool の設定。onYield で戻す上限など。 */
  readonly tools: { readonly maxContinues?: number; readonly disabled?: readonly string[] };
}

export interface ConfigVersion {
  readonly role: Role;
  readonly version: number;
  readonly data: RoleConfig;
  readonly author: string;
  readonly reason: string;
  readonly active: boolean;
}

/** Outer Loop が書き換えられる役割。ほかの役割の設定を版として足すことはできない。 */
export const OUTER_WRITABLE: readonly Role[] = ["planner", "builder"];

export interface ConfigRegistry {
  active(role: Role): Promise<ConfigVersion | undefined>;
  /** 新しい版を足す。有効にはしない。 */
  propose(role: Role, data: RoleConfig, author: string, reason: string): Promise<number>;
  /** 採用条件を通った版を有効にする。戻すときも前の版を有効にする。 */
  activate(role: Role, version: number): Promise<void>;
  history(role: Role, limit: number): Promise<readonly ConfigVersion[]>;
}
