import { mkdir, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { ObjectStore } from "@formica/core";

/** ローカルのディレクトリをオブジェクトストアにする。開発と、mock の上でのデモに使う。 */
export class DirectoryObjectStore implements ObjectStore {
  readonly #root: string;

  constructor(root: string) {
    this.#root = resolve(root);
  }

  #path(key: string): string {
    // S3 と同じく、key をそのまま一つの名前として扱う。.. を畳ませると、ある置き場の key で別の置き場を書き換えられる。
    if (key.split("/").some((part) => part === ".." || part === ".")) throw new Error(`Key has a relative segment: ${key}`);
    const path = resolve(this.#root, key);
    // キーで root の外を指せないようにする。
    if (path !== this.#root && !path.startsWith(this.#root + sep)) throw new Error(`Key escapes the store: ${key}`);
    return path;
  }

  async get(key: string): Promise<Uint8Array | undefined> {
    try {
      return new Uint8Array(await readFile(this.#path(key)));
    } catch (error) {
      if ((error as { code?: string }).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async put(key: string, body: Uint8Array | string): Promise<void> {
    const path = this.#path(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
  }

  async putIfAbsent(key: string, body: Uint8Array | string): Promise<boolean> {
    const path = this.#path(key);
    await mkdir(dirname(path), { recursive: true });
    try {
      const handle = await open(path, "wx");
      await handle.writeFile(body);
      await handle.close();
      return true;
    } catch (error) {
      if ((error as { code?: string }).code === "EEXIST") return false;
      throw error;
    }
  }

  async list(prefix: string): Promise<readonly string[]> {
    const out: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) await walk(path);
        else out.push(relative(this.#root, path).split(sep).join("/"));
      }
    };
    await walk(this.#root);
    return out.filter((key) => key.startsWith(prefix)).sort();
  }

  async remove(key: string): Promise<void> {
    await rm(this.#path(key), { force: true });
  }
}
