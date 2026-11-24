import { readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * 認証情報の取り出し口。Secrets Manager の値は External Secrets Operator が Kubernetes の Secret にし、
 * それを必要な役割の Pod にだけファイルとしてつなぐ。harness はファイルを読むだけで、保管先の API を知らない。
 * sandbox の Pod には何もつながない。
 */
export interface SecretSource {
  get(name: string): Promise<string>;
}

export class FileSecretSource implements SecretSource {
  readonly #directory: string;

  constructor(directory: string) {
    this.#directory = directory;
  }

  async get(name: string): Promise<string> {
    if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new Error(`Invalid secret name: ${name}`);
    return (await readFile(join(this.#directory, name), "utf8")).trim();
  }
}
