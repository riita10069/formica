import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, wrapTool, type ToolExecutionResult, type ToolPark } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { createWriteTool } from "@earendil-works/pi-durable/tools";
import type { Connection } from "@earendil-works/pi-env";
import { int, obj, str } from "@earendil-works/pi-schema";
import { posix } from "node:path";
import { editTool } from "./coding.ts";
import { LspClient } from "./lsp-client.ts";

export interface LspServerConfig {
  readonly language: string;
  /** sandbox の中で LSP サーバーを起動する argv。例えば typescript-language-server --stdio。 */
  readonly command: readonly string[];
  readonly fileExtensions: readonly string[];
}

interface Diagnostic {
  readonly range: { readonly start: { readonly line: number; readonly character: number } };
  readonly severity?: number;
  readonly message: string;
}

interface Server {
  readonly client: LspClient;
  readonly versions: Map<string, number>;
  readonly diagnostics: Map<string, Diagnostic[]>;
  readonly waiters: Map<string, (() => void)[]>;
}

type Location = { uri: string; range: { start: { line: number; character: number } } };

const text = (value: string) => [{ type: "text" as const, text: value }];
const SEVERITY = ["", "error", "warning", "info", "hint"];

/**
 * lsp の extension。定義、参照、診断を LSP サーバーに聞き、書き込みのたびに診断を返す。
 * まだ無いと思い込んで同じものを二度作る、という Ralph の失敗を、grep ではなく定義と参照で確かめることで防ぐ。
 * LSP サーバーは重い sandbox の中で pi-env の openProcess で動かし、stdio をつなぐ。
 */
export function createLspExtension(options: { readonly servers: readonly LspServerConfig[]; readonly diagnosticsWaitMs?: number }) {
  const servers = new Map<string, Promise<Server>>();

  const configFor = (path: string) => options.servers.find((s) => s.fileExtensions.some((ext) => path.endsWith(ext)));

  async function serverFor(env: ExecutionEnv, path: string): Promise<{ server: Server; uri: string; config: LspServerConfig }> {
    const config = configFor(path);
    if (config === undefined) throw new Error(`No language server is configured for ${path}`);
    const connection = (env as ExecutionEnv & { connection?: Connection }).connection;
    if (connection === undefined) throw new Error("Language servers run in the heavy sandbox; call provision first");
    const key = `${env.id}:${config.language}`;
    let starting = servers.get(key);
    if (starting !== undefined && (await starting).client.closed) {
      servers.delete(key);
      starting = undefined;
    }
    if (starting === undefined) {
      starting = (async () => {
        const client = await LspClient.start(connection, { cwd: env.cwd, argv: config.command });
        const server: Server = { client, versions: new Map(), diagnostics: new Map(), waiters: new Map() };
        client.on("textDocument/publishDiagnostics", (params) => {
          const { uri, diagnostics } = params as { uri: string; diagnostics: Diagnostic[] };
          server.diagnostics.set(uri, diagnostics);
          for (const wake of server.waiters.get(uri) ?? []) wake();
          server.waiters.delete(uri);
        });
        await client.request("initialize", {
          processId: null,
          rootUri: `file://${env.cwd}`,
          capabilities: { textDocument: { publishDiagnostics: {}, definition: {}, references: {} } },
        });
        client.notify("initialized", {});
        return server;
      })();
      servers.set(key, starting);
    }
    return { server: await starting, uri: `file://${posix.resolve(env.cwd, path)}`, config };
  }

  /** ファイルの今の中身をサーバーに渡し、それに対する診断を待つ。 */
  async function sync(env: ExecutionEnv, path: string, context: Context): Promise<{ server: Server; uri: string }> {
    const { server, uri, config } = await serverFor(env, path);
    const content = await env.readTextFile(path, context);
    if (!content.ok) throw content.error;
    const version = (server.versions.get(uri) ?? 0) + 1;
    const published = new Promise<void>((resolve) => {
      server.waiters.set(uri, [...(server.waiters.get(uri) ?? []), resolve]);
      setTimeout(resolve, options.diagnosticsWaitMs ?? 5_000);
    });
    if (version === 1) {
      server.client.notify("textDocument/didOpen", {
        textDocument: { uri, languageId: config.language, version, text: content.value },
      });
    } else {
      server.client.notify("textDocument/didChange", {
        textDocument: { uri, version },
        contentChanges: [{ text: content.value }],
      });
    }
    server.versions.set(uri, version);
    await published;
    return { server, uri };
  }

  const relative = (env: ExecutionEnv, uri: string) => posix.relative(env.cwd, uri.replace(/^file:\/\//, ""));
  const formatDiagnostics = (env: ExecutionEnv, uri: string, diagnostics: readonly Diagnostic[]) =>
    diagnostics.length === 0
      ? "No diagnostics."
      : diagnostics
          .map((d) => `${relative(env, uri)}:${d.range.start.line + 1}:${d.range.start.character + 1} ${SEVERITY[d.severity ?? 1] ?? ""} ${d.message}`)
          .join("\n");
  const formatLocations = (env: ExecutionEnv, locations: Location | Location[] | null) => {
    const list = locations === null ? [] : Array.isArray(locations) ? locations : [locations];
    return list.length === 0
      ? "No locations."
      : list.map((l) => `${relative(env, l.uri)}:${l.range.start.line + 1}:${l.range.start.character + 1}`).join("\n");
  };

  const position = obj({ path: str(), line: int({ minimum: 1 }), column: int({ minimum: 1 }) });
  const locate = (method: "textDocument/definition" | "textDocument/references") =>
    async (
      args: { path: string; line: number; column: number },
      env: ExecutionEnv | undefined,
      context: Context,
    ): Promise<ToolExecutionResult> => {
      if (env === undefined) return { output: text("No sandbox is available"), isError: true };
      try {
        const { server, uri } = await sync(env, args.path, context);
        const result = await server.client.request<Location | Location[] | null>(method, {
          textDocument: { uri },
          position: { line: args.line - 1, character: args.column - 1 },
          ...(method === "textDocument/references" ? { context: { includeDeclaration: true } } : {}),
        });
        return { output: text(formatLocations(env, result)) };
      } catch (error) {
        return { output: text((error as Error).message), isError: true };
      }
    };

  const definition = defineTool({
    name: "lsp_definition",
    description: "Find where the symbol at path:line:column is defined. Prefer this over grep to check whether something already exists.",
    parameters: position,
    replay: "safe",
    execute: (args, api, context) => locate("textDocument/definition")(args, api.env, context),
  });
  const references = defineTool({
    name: "lsp_references",
    description: "Find every reference to the symbol at path:line:column.",
    parameters: position,
    replay: "safe",
    execute: (args, api, context) => locate("textDocument/references")(args, api.env, context),
  });
  const diagnostics = defineTool({
    name: "lsp_diagnostics",
    description: "Report the language server's diagnostics for a file.",
    parameters: obj({ path: str() }),
    replay: "safe",
    execute: async (args, api, context) => {
      if (api.env === undefined) return { output: text("No sandbox is available"), isError: true };
      try {
        const { server, uri } = await sync(api.env, args.path, context);
        return { output: text(formatDiagnostics(api.env, uri, server.diagnostics.get(uri) ?? [])) };
      } catch (error) {
        return { output: text((error as Error).message), isError: true };
      }
    },
  });

  /** 書き込みのあとに診断を付けて返す。診断が取れなくても、書き込みの結果はそのまま返す。 */
  const withDiagnostics = <T extends { path: string }>(
    base: {
      execute: (args: T, api: Parameters<typeof diagnostics.execute>[1], context: Context) => Promise<ToolExecutionResult | ToolPark>;
    },
  ) =>
    async (args: T, api: Parameters<typeof diagnostics.execute>[1], context: Context): Promise<ToolExecutionResult | ToolPark> => {
      const result = await base.execute(args, api, context);
      // 包む側は眠らない。元のツールが眠るなら、その park をそのまま返す。
      if ("sleep" in result || "wait" in result) return result;
      if (result.isError === true || api.env === undefined || configFor(args.path) === undefined) return result;
      try {
        const { server, uri } = await sync(api.env, args.path, context);
        const found = formatDiagnostics(api.env, uri, server.diagnostics.get(uri) ?? []);
        return { ...result, output: [...(result.output ?? []), ...text(`\nDiagnostics:\n${found}`)] };
      } catch {
        return result;
      }
    };

  return defineExtension({
    name: "formica.lsp",
    tools: [definition, references, diagnostics],
    wraps: [
      wrapTool(editTool, (base) => ({ ...base, execute: withDiagnostics(base) })),
      wrapTool(createWriteTool(), (base) => ({ ...base, execute: withDiagnostics(base) })),
    ],
  });
}
