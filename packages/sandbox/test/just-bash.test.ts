import { registerEnvConformance } from "@earendil-works/pi-durable/testing";
import { describe, expect, it } from "vitest";
import { JustBashEnv } from "../src/just-bash-env.ts";

// 軽い sandbox も、Durable の CodingTools と同じ結果を返すことを env conformance で確かめる。
registerEnvConformance(
  { describe, expect, it },
  "JustBashEnv",
  async (use) => {
    const env = new JustBashEnv({ cwd: `/work/${Math.random().toString(36).slice(2)}` });
    await use(env);
  },
  { shell: ["bash", "-c"], symlinks: true },
);
