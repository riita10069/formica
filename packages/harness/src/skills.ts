import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { deniedSkill, type FixedLayerRules, type Role } from "@formica/core";

/** Agent の YAML で宣言する skill。path を書かなければ harness のイメージに入っている skill を使う。 */
export interface SkillRef {
  readonly name: string;
  /** operator が ConfigMap から mount した SKILL.md の場所。 */
  readonly path?: string;
  /**
   * SKILL.md の中身の sha256。書けば、読んだ中身がこの hash と違うときに起動しない。ConfigMap の skill は Agent の YAML を
   * 書けない人でも ConfigMap を書き換えれば中身を替えられるので、確かめた中身だけを system prompt に入れられるようにする。
   */
  readonly sha256?: string;
}

export interface Skill {
  readonly name: string;
  readonly text: string;
  /** 読んだ SKILL.md の中身の sha256。来歴に残し、固定層の denylist と比べる。 */
  readonly sha256?: string;
}

/** SKILL.md の中身の hash。front matter も含めた file のすべての byte で数える。 */
export const skillHash = (content: string | Buffer): string => createHash("sha256").update(content).digest("hex");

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
export function loadSkills(role: Role, declared: readonly SkillRef[] | undefined, dir = BUILTIN_SKILLS_DIR, rules?: Pick<FixedLayerRules, "denylist">): Skill[] {
  const refs: readonly SkillRef[] = declared ?? (DEFAULT_SKILLS[role] ?? []).map((name) => ({ name }));
  const seen = new Set<string>();
  return refs.map((ref) => {
    if (!NAME.test(ref.name)) throw new Error(`skill ${ref.name} needs a lower-case name`);
    if (seen.has(ref.name)) throw new Error(`skill ${ref.name} appears twice`);
    seen.add(ref.name);
    const file = ref.path ?? join(dir, ref.name, "SKILL.md");
    if (!existsSync(file)) throw new Error(`skill ${ref.name} is not at ${file}`);
    if (ref.sha256 !== undefined && !/^[0-9a-f]{64}$/.test(ref.sha256)) throw new Error(`skill ${ref.name} needs a sha256 of 64 lower-case hex digits`);
    // 確かめた byte と読む byte を同じにする。読み直すと、その間に ConfigMap の中身が替わりうる。
    const raw = readFileSync(file);
    const sha256 = skillHash(raw);
    if (ref.sha256 !== undefined && ref.sha256 !== sha256) throw new Error(`skill ${ref.name} at ${file} has sha256 ${sha256}, not the pinned ${ref.sha256}`);
    if (rules !== undefined && deniedSkill(rules, sha256)) throw new Error(`skill ${ref.name} (sha256 ${sha256}) is on the fixed layer's skill denylist`);
    const text = skillBody(raw.toString("utf8"));
    if (text === "") throw new Error(`skill ${ref.name} is empty`);
    return { name: ref.name, text, sha256 };
  });
}
