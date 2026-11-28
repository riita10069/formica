import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localDaemon } from "@earendil-works/pi-env";
import type { ClaimOptions, SandboxHandle, SandboxProvider } from "./provider.ts";

/**
 * 手元のマシンで pi-env の daemon を動かす provider。隔離はしないので、テストと開発にだけ使う。
 * Agent Sandbox の provider と同じ契約を持つので、Inner Loop の通しのテストで重い sandbox の代わりになる。
 */
export class LocalDaemonProvider implements SandboxProvider {
  readonly #sandboxes = new Map<string, { workdir: string; paused: boolean }>();
  readonly claims: string[] = [];

  claim(key: string, _options: ClaimOptions): Promise<SandboxHandle> {
    let sandbox = this.#sandboxes.get(key);
    if (sandbox === undefined) {
      sandbox = { workdir: mkdtempSync(join(tmpdir(), "formica-sandbox-")), paused: false };
      this.#sandboxes.set(key, sandbox);
      this.claims.push(key);
    }
    sandbox.paused = false;
    const workdir = sandbox.workdir;
    return Promise.resolve({ key, workdir, daemonCommand: () => Promise.resolve([localDaemon()]) });
  }

  pause(key: string): Promise<void> {
    const sandbox = this.#sandboxes.get(key);
    if (sandbox !== undefined) sandbox.paused = true;
    return Promise.resolve();
  }

  release(key: string): Promise<void> {
    const sandbox = this.#sandboxes.get(key);
    if (sandbox !== undefined) rmSync(sandbox.workdir, { recursive: true, force: true });
    this.#sandboxes.delete(key);
    return Promise.resolve();
  }

  /** まだ手放していない sandbox の key。 */
  get held(): readonly string[] {
    return [...this.#sandboxes.keys()];
  }

  isPaused(key: string): boolean {
    return this.#sandboxes.get(key)?.paused ?? false;
  }
}
