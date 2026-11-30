import { describe, expect, it } from "vitest";
import { parseRigManifest, unlistedPlaybookFiles } from "../src/rig.ts";

describe("unlistedPlaybookFiles", () => {
  it("names the playbook files a command runs that the rig does not put into the sandbox", () => {
    const rig = parseRigManifest({
      name: "shop",
      pool: "node",
      setup: [],
      checks: [],
      files: ["e2e/token.mjs", "data/decks/a.tgz.b64"],
      launch: { command: 'sh "$FORMICA_PLAYBOOK/data/unpack.sh" && make run' },
      probes: [
        { name: "cli", kind: "exec", command: 'node "$FORMICA_PLAYBOOK/e2e/token.mjs" {*}' },
        { name: "publish", kind: "exec", command: 'node "${FORMICA_PLAYBOOK}/e2e/publish.mjs" {*}' },
        { name: "decks", kind: "exec", command: 'ls "$FORMICA_PLAYBOOK/data/decks/"' },
      ],
    });
    expect(unlistedPlaybookFiles(rig)).toEqual(["data/unpack.sh", "e2e/publish.mjs"]);
  });
});
