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

  it("install every package the shipped source imports, since the images install only production dependencies", () => {
    // イメージは pnpm install --prod で作るので、src が読む package が devDependencies にあると、Pod が起動した時に見つからない。
    const walk = (dir: URL): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(new URL(`${e.name}/`, dir)) : e.name.endsWith(".ts") ? [readFileSync(new URL(e.name, dir), "utf8")] : []));
    for (const name of readdirSync(new URL("packages/", root))) {
      const pkgFile = new URL(`packages/${name}/package.json`, root);
      const src = new URL(`packages/${name}/src/`, root);
      if (!existsSync(pkgFile) || !existsSync(src)) continue;
      const pkg = JSON.parse(readFileSync(pkgFile, "utf8")) as { name: string; dependencies?: Record<string, string> };
      const deps = new Set(Object.keys(pkg.dependencies ?? {}));
      for (const text of walk(src)) {
        for (const m of text.matchAll(/^import (?!type )[^;]*? from "(@[\w-]+\/[\w.-]+|[\w.-]+)(?:\/[^"]*)?";/gm)) {
          const dep = m[1]!;
          if (dep.startsWith("node:") || dep === pkg.name || !/^(@|[a-z])/.test(dep) || ["node"].includes(dep)) continue;
          expect(deps.has(dep), `${pkg.name} imports ${dep} but does not depend on it for production`).toBe(true);
        }
      }
    }
  });

  it("pin every base image by digest, keeping the tag only for the reader", () => {
    // tag は registry の側で付け替えられる。同じ tag が別の中身を指すと、同じ commit から別のイメージができ、来歴の記録が嘘になる。
    // digest で固めると、base を変えるには Dockerfile の差分が要り、レビューと来歴に残る。
    for (const name of readdirSync(new URL("images/", root))) {
      const file = new URL(`images/${name}/Dockerfile`, root);
      if (!existsSync(file)) continue;
      for (const m of readFileSync(file, "utf8").matchAll(/^FROM\s+(\S+)/gm)) {
        expect(m[1], `${name}: ${m[1]}`).toMatch(/^[^@\s]+:[^@\s]+@sha256:[0-9a-f]{64}$/);
      }
    }
  });

  it("pin every GitHub action by commit SHA, since a tag of an action can be moved to other code", () => {
    for (const name of readdirSync(new URL(".github/workflows/", root))) {
      for (const m of readFileSync(new URL(`.github/workflows/${name}`, root), "utf8").matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)) {
        expect(m[1], `${name}: ${m[1]}`).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
      }
    }
  });

  it("release images with provenance, an SBOM, a keyless signature and a build attestation on the digest", () => {
    const release = readFileSync(new URL(".github/workflows/release.yml", root), "utf8");
    expect(release).toContain("--provenance=mode=max --sbom=true");
    expect(release).toMatch(/^ {2}id-token: write$/m);
    expect(release).toMatch(/^ {2}attestations: write$/m);
    expect(release).toContain('cosign sign --yes --recursive "${IMAGE}@${DIGEST}"');
    expect(release).toMatch(/uses: actions\/attest-build-provenance@[0-9a-f]{40}/);
    expect(release).toMatch(/uses: sigstore\/cosign-installer@[0-9a-f]{40}/);
  });

  it("make package managers wait three days after a release, both for formica and inside the sandbox", () => {
    expect(readFileSync(new URL("pnpm-workspace.yaml", root), "utf8")).toMatch(/^minimumReleaseAge: 4320$/m);
    const sandbox = readFileSync(new URL("images/sandbox/Dockerfile", root), "utf8");
    expect(sandbox).toContain("printf 'min-release-age=3\\n' >> /usr/local/etc/npmrc");
    expect(sandbox).toContain("printf 'minimumReleaseAge: 4320\\n' > /home/sandbox/.config/pnpm/config.yaml");
    expect(sandbox).toContain("printf 'minimum-release-age=4320\\n' > /home/sandbox/.config/pnpm/rc");
    expect(sandbox).toContain(`printf 'exclude-newer = "3 days"\\n' > /etc/uv/uv.toml`);
    // 版を固定して入れる道具より後に置く。前に置くと、固定した版が 3 日たっていないだけでイメージが作れない。
    expect(sandbox.indexOf("min-release-age")).toBeGreaterThan(sandbox.indexOf("typescript-language-server@"));
  });

  it("start the harness without the SIGUSR1 inspector, so a candidate cannot pause the process watching it", () => {
    expect(readFileSync(new URL("images/harness/Dockerfile", root), "utf8")).toMatch(/^ENTRYPOINT \["node", "--disable-sigusr1", /m);
  });

  it("put the sandbox daemon for both architectures into the sandbox image", () => {
    const bin = new URL("packages/sandbox/node_modules/@earendil-works/pi-env/bin/", root);
    for (const arch of ["x64", "arm64"]) expect(existsSync(new URL(`pi-env-linux-${arch}`, bin)), arch).toBe(true);
  });

  it("let git work in the sandbox's workspace, which belongs to root on the EBS volume and is written through fsGroup", () => {
    expect(readFileSync(new URL("images/sandbox/Dockerfile", root), "utf8")).toContain("git config --system --add safe.directory '*'");
  });

  it("put the sandbox browser and a Chromium that matches its Playwright into the sandbox image", () => {
    const dockerfile = readFileSync(new URL("images/sandbox/Dockerfile", root), "utf8");
    expect(dockerfile).toContain("COPY packages/sandbox/src/browser /opt/formica/pkg/packages/sandbox/src/browser");
    expect(dockerfile).toContain("playwright-core/cli.js install --with-deps --only-shell chromium");
    expect(dockerfile).toContain("ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright");
  });

  it("bundle the session workflows when the harness image is built, so a pod with a read-only root never runs webpack and swc", () => {
    const dockerfile = readFileSync(new URL("images/harness/Dockerfile", root), "utf8");
    expect(dockerfile).toContain("RUN node /app/packages/orchestration/src/bundle.ts /app/workflow-bundle.js");
    expect(dockerfile).toContain("ENV FORMICA_WORKFLOW_BUNDLE=/app/workflow-bundle.js");
  });
});
