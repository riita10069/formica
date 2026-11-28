/**
 * task の scenario を置く holdout の場所。リポジトリと task の key を両方入れるので、judge はここから固定層の rig を決め、
 * 採点する側はここから task を数える。障害から生まれた task の key はリポジトリを含まないため、リポジトリを別に入れる。
 */
export const taskPrefix = (repo: string, key: string, spec?: string): string => `holdout/tasks/${repo}/${key}/${spec === undefined ? "" : `${spec}/`}`;

/**
 * task の置き場からリポジトリと key を読む。spec の digest で分けた置き場では、最後の digest の段を外す。QA は書いた spec の digest
 * の下に scenario を置き、judge は plan の元の spec の digest の下だけを読むので、spec が変わると古い scenario は採点に入らない。
 */
export function parseTaskPrefix(prefix: string): { readonly repo: string; readonly key: string } | undefined {
  const match = /^holdout\/tasks\/([\w.-]+\/[\w.-]+)\/([^/].*?)\/(?:[0-9a-f]{16}\/)?$/.exec(prefix);
  return match === null ? undefined : { repo: match[1]!, key: match[2]! };
}

/**
 * 評価の採点にだけ使う scenario の置き場。採点する process が固定層や再生したイベントから書き、評価される側の QA は書けず、
 * judge はここの scenario をここの step definition だけで確かめる。
 */
export const scoringPrefix = (repo: string, key: string): string => `holdout/scoring/${repo}/${key}/`;
