import { fileURLToPath } from "node:url";

/** sandbox のイメージの中のブラウザの cli。images/sandbox/Dockerfile がここに置く。 */
export const BROWSER_CLI_IMAGE = "/opt/formica/pkg/packages/sandbox/src/browser/cli.ts";

/** 手元の sandbox で使う cli。手元の sandbox はこのリポジトリをそのまま使う。 */
export const BROWSER_CLI_LOCAL = fileURLToPath(new URL("./cli.ts", import.meta.url));
