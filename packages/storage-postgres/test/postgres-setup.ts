import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    pgUrl: string;
  }
}

/**
 * テストのための PostgreSQL。FORMICA_TEST_PG_URL があればそれを使い、無ければ一時ディレクトリに initdb して
 * 立てる。listen_addresses を空にして TCP を開かず、Unix socket だけで受けるので、外からは届かない。
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const given = process.env.FORMICA_TEST_PG_URL;
  if (given !== undefined && given !== "") {
    project.provide("pgUrl", given);
    return async () => {};
  }
  const root = mkdtempSync(join(tmpdir(), "formica-pg-"));
  const data = join(root, "data");
  execFileSync("initdb", ["-D", data, "-U", "postgres", "--auth=trust", "--no-sync", "-E", "UTF8"], { stdio: "ignore" });
  const server: ChildProcess = spawn(
    "postgres",
    ["-D", data, "-k", root, "-c", "listen_addresses=", "-c", "fsync=off", "-c", "max_connections=200", "-p", "5432"],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  let log = "";
  server.stderr?.on("data", (chunk: Buffer) => (log += chunk.toString()));
  const url = `postgresql://postgres@/postgres?host=${encodeURIComponent(root)}&port=5432`;
  await waitUntilReady(root, () => log);
  project.provide("pgUrl", url);
  return async () => {
    server.kill("SIGINT");
    await new Promise((resolve) => server.once("exit", resolve));
    rmSync(root, { recursive: true, force: true });
  };
}

async function waitUntilReady(socketDir: string, log: () => string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      execFileSync("pg_isready", ["-h", socketDir, "-p", "5432", "-U", "postgres"], { stdio: "ignore" });
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(`PostgreSQL did not start:\n${log()}`);
}
