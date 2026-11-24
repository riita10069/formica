/**
 * task の scenario を置く holdout の場所。リポジトリと task の key を両方入れるので、judge はここから固定層の rig を決め、
 * 採点する側はここから task を数える。障害から生まれた task の key はリポジトリを含まないため、リポジトリを別に入れる。
 */
export const taskPrefix = (repo: string, key: string): string => `holdout/tasks/${repo}/${key}/`;

export function parseTaskPrefix(prefix: string): { readonly repo: string; readonly key: string } | undefined {
  const match = /^holdout\/tasks\/([\w.-]+\/[\w.-]+)\/([^/].*)\/$/.exec(prefix);
  return match === null ? undefined : { repo: match[1]!, key: match[2]! };
}
