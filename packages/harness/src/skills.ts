import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Role } from "@formica/core";

/** Agent の YAML で宣言する skill。path を書かなければ harness のイメージに入っている skill を使う。 */
export interface SkillRef {
  readonly name: string;
  /** operator が ConfigMap から mount した SKILL.md の場所。 */
  readonly path?: string;
}

export interface Skill {
  readonly name: string;
  readonly text: string;
}

/**
 * 役割ごとの既定の skill。Agent の YAML で skills を書かなければこれを使い、空の list を書けば外れる。コードを書く builder と、
 * formica 自身のコードを書く meta には、LLM がコードを書くときの癖を抑える karpathy-guidelines を入れる。計画、採点、受け付けの
 * 役割はコードを書かないので入れない。
 */
export const DEFAULT_SKILLS: Readonly<Partial<Record<Role, readonly string[]>>> = {
  builder: ["karpathy-guidelines"],
  meta: ["karpathy-guidelines"],
};

/** harness のイメージに入っている skill の置き場。リポジトリの skills/ を、イメージの /app/skills に写す。 */
export const BUILTIN_SKILLS_DIR = process.env.FORMICA_SKILLS_DIR ?? fileURLToPath(new URL("../../../skills/", import.meta.url));

const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** SKILL.md の front matter を外し、本文だけを system prompt の節にする。 */
export function skillBody(markdown: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(markdown);
  return (match === null ? markdown : markdown.slice(match[0].length)).trim();
}

/**
 * 役割の skill を読む。宣言が無ければ役割の既定を使う。読めない skill があれば起動しない。名前を間違えた Agent の YAML が、
 * 黙って skill の無い役割を動かさないようにする。
 */
export function loadSkills(role: Role, declared: readonly SkillRef[] | undefined, dir = BUILTIN_SKILLS_DIR): Skill[] {
  const refs: readonly SkillRef[] = declared ?? (DEFAULT_SKILLS[role] ?? []).map((name) => ({ name }));
  const seen = new Set<string>();
  return refs.map((ref) => {
    if (!NAME.test(ref.name)) throw new Error(`skill ${ref.name} needs a lower-case name`);
    if (seen.has(ref.name)) throw new Error(`skill ${ref.name} appears twice`);
    seen.add(ref.name);
    const file = ref.path ?? join(dir, ref.name, "SKILL.md");
    if (!existsSync(file)) throw new Error(`skill ${ref.name} is not at ${file}`);
    const text = skillBody(readFileSync(file, "utf8"));
    if (text === "") throw new Error(`skill ${ref.name} is empty`);
    return { name: ref.name, text };
  });
}
