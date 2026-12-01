import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type JsonObject, type ToolRegistration } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { openProcess, type Connection } from "@earendil-works/pi-env";
import {
  createMcpToolName,
  McpClient,
  normalizeMcpInputSchema,
  PipeTransport,
  toLlmContent,
  type McpTransport,
} from "@earendil-works/pi-mcp";
import { obj, opt, str, unsafe } from "@earendil-works/pi-schema";
import { screened, type ToolDescriptor } from "@formica/policy";
import { trackUse } from "@formica/sandbox";

/**
 * MCP サーバーの置き場所。認証情報が要らないものは sandbox の中で動かし、要るものは harness 側の proxy の後ろに置く。
 * proxy だけが Secrets Manager からトークンを取り出すので、harness にも sandbox にもトークンは来ない。
 */
export type McpServerConfig =
  | { readonly name: string; readonly location: "sandbox"; readonly command: readonly string[]; readonly group: string }
  | { readonly name: string; readonly location: "harness"; readonly url: string; readonly group: string };

const text = (value: string) => [{ type: "text" as const, text: value }];

/**
 * MCP のサーバーが返した文章を、モデルに渡す前に外の文章として通す。サーバーは外の文章 (チケット、文書、検索の結果) を返し、
 * 返す中身はサーバーの作者とその先のデータの書き手が決める。画像のような文章でない部分はそのまま渡す。
 */
const screenContent = (content: ReturnType<typeof toLlmContent>): ReturnType<typeof toLlmContent> =>
  content.map((part) => (part.type === "text" ? { ...part, text: screened(part.text) } : part));

export interface McpExtensionOptions {
  readonly servers: readonly McpServerConfig[];
  /** proxy の後ろのサーバーへの transport。本番では proxy への StreamableHttpTransport、テストではメモリの transport。 */
  readonly connectHarness: (server: Extract<McpServerConfig, { location: "harness" }>) => McpTransport;
}

/**
 * mcp の extension。proxy の後ろのサーバーの道具は一つずつツールとして出す。sandbox の中のサーバーは sandbox ができるまで
 * 道具の一覧が分からないので、サーバーごとに一つのツールで一覧と呼び出しを受ける。どの道具も guard の hook を通る。
 */
export async function createMcpExtension(
  options: McpExtensionOptions,
): Promise<{ extension: ReturnType<typeof defineExtension>; descriptors: ToolDescriptor[]; close(): Promise<void> }> {
  const tools: ToolRegistration[] = [];
  const descriptors: ToolDescriptor[] = [];
  const clients: McpClient[] = [];
  const taken = new Set<string>();

  for (const server of options.servers) {
    if (server.location !== "harness") continue;
    const client = new McpClient({ name: "formica", version: "1.0.0" });
    await client.connect(options.connectHarness(server));
    clients.push(client);
    for (const tool of await client.listTools()) {
      const name = createMcpToolName(server.name, tool.name, (candidate) => taken.has(candidate));
      taken.add(name);
      descriptors.push({ name, group: server.group, location: "harness", readsHoldout: false });
      tools.push(
        defineTool({
          name,
          // 道具の説明はサーバーの作者が書き、モデルは毎回の request で読むので、外の文章として通す。
          description: screened(tool.description ?? tool.name),
          parameters: unsafe<JsonObject>(normalizeMcpInputSchema(tool.inputSchema) as never),
          execute: async (args) => {
            const result = await client.callTool(tool.name, args);
            return { output: screenContent(toLlmContent(result)), isError: result.isError === true };
          },
        }),
      );
    }
  }

  // client は daemon への接続ごとに覚える。壊れた sandbox を取り直すと env の id は同じで接続が新しくなるので、id で覚えると
  // 死んだ process の client を使い続ける。
  const sandboxClients = new WeakMap<Connection, Map<string, Promise<McpClient>>>();
  const opened = new Set<Promise<McpClient>>();
  const forget = (connection: Connection, server: string, client: Promise<McpClient>) => {
    const byServer = sandboxClients.get(connection);
    if (byServer?.get(server) === client) byServer.delete(server);
    opened.delete(client);
    void client.then((c) => c.close()).catch(() => undefined);
  };
  const sandboxClient = (env: ExecutionEnv, server: Extract<McpServerConfig, { location: "sandbox" }>) => {
    const connection = (env as ExecutionEnv & { connection?: Connection }).connection;
    if (connection === undefined) throw new Error("This MCP server runs in the heavy sandbox; call provision first");
    let byServer = sandboxClients.get(connection);
    if (byServer === undefined) {
      byServer = new Map();
      sandboxClients.set(connection, byServer);
    }
    const key = server.name;
    let client = byServer.get(key);
    if (client === undefined) {
      client = (async () => {
        const created = new McpClient({ name: "formica", version: "1.0.0" });
        await created.connect(
          new PipeTransport({ open: (handlers) => openProcess(connection, { cwd: env.cwd, argv: [...server.command], ...handlers }) }),
        );
        return created;
      })();
      // つなげなかったときは覚えず、次の呼び出しでつなぎ直す。
      const created = client;
      created.catch(() => forget(connection, key, created));
      byServer.set(key, created);
      opened.add(created);
    }
    return { client, drop: () => forget(connection, key, client) };
  };

  for (const server of options.servers) {
    if (server.location !== "sandbox") continue;
    const name = createMcpToolName(server.name, "call", (candidate) => taken.has(candidate));
    taken.add(name);
    descriptors.push({ name, group: server.group, location: "sandbox", readsHoldout: false });
    tools.push(
      defineTool({
        name,
        description: `Use the ${server.name} MCP server. Omit tool to list its tools and their input schemas; pass tool and arguments to call one.`,
        parameters: obj({ tool: opt(str()), arguments: opt(unsafe<JsonObject>()) }),
        execute: async (args, api, context: Context) => {
          if (api.env === undefined) return { output: text("No sandbox is available"), isError: true };
          let cached: ReturnType<typeof sandboxClient> | undefined;
          try {
            cached = sandboxClient(api.env, server);
            const { client } = cached;
            // サーバーとの話は env の関数を通らないので、話している間を sandbox を使っている時間に数える。
            return await trackUse(api.env, async () => {
              const ready = await client;
              if (args.tool === undefined) {
                const listed = await ready.listTools();
                // 道具の説明もサーバーの作者が書く文章なので、呼び出しの結果と同じく通す。
                return { output: text(screened(listed.map((t) => `${t.name}: ${t.description ?? ""}\n${JSON.stringify(t.inputSchema)}`).join("\n\n"))) };
              }
              const result = await ready.callTool(args.tool, args.arguments ?? {}, { signal: context.abortSignal });
              return { output: screenContent(toLlmContent(result)), isError: result.isError === true };
            });
          } catch (error) {
            // 呼び出しが投げたのは、サーバーの process か接続が壊れたとき。覚えた client を捨て、次はつなぎ直す。
            cached?.drop();
            return { output: text((error as Error).message), isError: true };
          }
        },
      }),
    );
  }

  return {
    extension: defineExtension({ name: "formica.mcp", tools }),
    descriptors,
    async close() {
      for (const client of clients) await client.close();
      for (const client of opened) await (await client.catch(() => undefined))?.close();
    },
  };
}
