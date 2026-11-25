import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const root = new URL("../../", import.meta.url);

describe("the image builds", () => {
  it("copy only paths that the pnpm install inside the build actually produces", () => {
    // Dockerfile の中の install は、手元の install と同じ lockfile と workspace で動く。stage の /pkg の下から COPY する path が、
    // 手元の install にも在ることを確かめる。pnpm は依存を宣言した package の node_modules にだけ link するので、root の
    // node_modules を当てにした path はここで見つかる。
    for (const name of readdirSync(new URL("images/", root))) {
      const file = new URL(`images/${name}/Dockerfile`, root);
      if (!existsSync(file)) continue;
      for (const m of readFileSync(file, "utf8").matchAll(/^COPY --from=\w+ \/pkg\/(\S+)/gm)) {
        expect(existsSync(new URL(m[1]!, root)), `${name}: ${m[1]}`).toBe(true);
      }
    }
  });

  it("start the harness without the SIGUSR1 inspector, so a candidate cannot pause the process watching it", () => {
    expect(readFileSync(new URL("images/harness/Dockerfile", root), "utf8")).toMatch(/^ENTRYPOINT \["node", "--disable-sigusr1", /m);
  });

  it("put the sandbox daemon for both architectures into the sandbox image", () => {
    const bin = new URL("packages/sandbox/node_modules/@earendil-works/pi-env/bin/", root);
    for (const arch of ["x64", "arm64"]) expect(existsSync(new URL(`pi-env-linux-${arch}`, bin)), arch).toBe(true);
  });
});
