/**
 * 作業ツリーの lockfile が固定する package を name@version の形で読み出す。固定層の denylist の packages と比べるためのもので、
 * lockfile の意味を解くことはしない。どの形式も、書かれている名前と版を拾うだけにする。builder が依存を足しても、lockfile に
 * 乗った版はここで必ず見える。
 */

/** 読む lockfile の名前。requirements は requirements.txt と requirements-dev.txt のような名前も読む。 */
export const LOCKFILE_PATTERN = /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|go\.sum|requirements[^/]*\.txt)$/;

export const isLockfile = (path: string): boolean => LOCKFILE_PATTERN.test(path);

/** Python の package の名前は、大文字と小文字、- と _ と . を区別しない。PEP 503 の正規化に揃える。 */
const pythonName = (name: string) => name.toLowerCase().replace(/[-_.]+/g, "-");

/** lockfile が固定する package の name@version。形式の分からない名前の file は空を返す。 */
export function lockedPackages(path: string, text: string): string[] {
  const out = new Set<string>();
  const name = path.split("/").at(-1) ?? path;
  if (name === "package-lock.json") {
    let parsed: { packages?: Record<string, { version?: unknown }>; dependencies?: Record<string, unknown> };
    try {
      parsed = JSON.parse(text) as typeof parsed;
    } catch {
      return [];
    }
    // lockfileVersion 2 と 3 は packages の鍵に node_modules/ の path を持つ。最後の node_modules/ のあとが名前。
    for (const [key, entry] of Object.entries(parsed.packages ?? {})) {
      const at = key.lastIndexOf("node_modules/");
      if (at < 0 || typeof entry.version !== "string") continue;
      out.add(`${key.slice(at + "node_modules/".length)}@${entry.version}`);
    }
    // lockfileVersion 1 は dependencies を入れ子にする。
    const walk = (deps: Record<string, unknown> | undefined) => {
      for (const [dep, entry] of Object.entries(deps ?? {})) {
        const e = entry as { version?: unknown; dependencies?: Record<string, unknown> };
        if (typeof e.version === "string") out.add(`${dep}@${e.version}`);
        walk(e.dependencies);
      }
    };
    walk(parsed.dependencies);
  } else if (name === "pnpm-lock.yaml") {
    // v6 は /name@1.2.3: か /name/1.2.3:、v9 は name@1.2.3:。peer の組み合わせは (react@18.0.0) のように後ろに付く。
    for (const m of text.matchAll(/^\s+['"]?\/?((?:@[^@/\s'"]+\/)?[^@/\s'"(]+)[@/](\d[^\s'"():]*)/gm)) out.add(`${m[1]}@${m[2]}`);
  } else if (name === "go.sum") {
    for (const m of text.matchAll(/^(\S+) (v[^\s/]+)(?:\/go\.mod)? \S+$/gm)) out.add(`${m[1]}@${m[2]}`);
  } else if (/^requirements[^/]*\.txt$/.test(name)) {
    for (const m of text.matchAll(/^\s*([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*===?\s*([^\s;#\\]+)/gm)) out.add(`${pythonName(m[1]!)}@${m[2]}`);
  }
  return [...out];
}

/** lockfile が固定する package のうち、denylist にあるもの。Python の名前は正規化して比べる。 */
export function deniedPackages(denied: readonly string[], path: string, text: string): string[] {
  if (denied.length === 0) return [];
  const python = /requirements[^/]*\.txt$/.test(path);
  const wanted = new Set(
    denied.map((entry) => {
      if (!python) return entry;
      const at = entry.lastIndexOf("@");
      return `${pythonName(entry.slice(0, at))}${entry.slice(at)}`;
    }),
  );
  return lockedPackages(path, text).filter((p) => wanted.has(p));
}
