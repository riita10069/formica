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
import type { ToolDescriptor } from "@formica/policy";

/**
 * MCP サーバーの置き場所。認証情報が要らないものは sandbox の中で動かし、要るものは harness 側の proxy の後ろに置く。
 * proxy だけが Secrets Manager からトークンを取り出すので、harness にも sandbox にもトークンは来ない。
 */
export type McpServerConfig =
  | { readonly name: string; readonly location: "sandbox"; readonly command: readonly string[]; readonly group: string }
  | { readonly name: string; readonly location: "harness"; readonly url: string; readonly group: string };

const text = (value: string) => [{ type: "text" as const, text: value }];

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
          description: tool.description ?? tool.name,
          parameters: unsafe<JsonObject>(normalizeMcpInputSchema(tool.inputSchema) as never),
          execute: async (args) => {
            const result = await client.callTool(tool.name, args);
            return { output: toLlmContent(result), isError: result.isError === true };
          },
        }),
      );
    }
  }

  const sandboxClients = new Map<string, Promise<McpClient>>();
  const sandboxClient = (env: ExecutionEnv, server: Extract<McpServerConfig, { location: "sandbox" }>) => {
    const connection = (env as ExecutionEnv & { connection?: Connection }).connection;
    if (connection === undefined) throw new Error("This MCP server runs in the heavy sandbox; call provision first");
    const key = `${env.id}:${server.name}`;
    let client = sandboxClients.get(key);
    if (client === undefined) {
      client = (async () => {
        const created = new McpClient({ name: "formica", version: "1.0.0" });
        await created.connect(
          new PipeTransport({ open: (handlers) => openProcess(connection, { cwd: env.cwd, argv: [...server.command], ...handlers }) }),
        );
        return created;
      })();
      // つなげなかったときは覚えず、次の呼び出しでつなぎ直す。
      client.catch(() => sandboxClients.delete(key));
      sandboxClients.set(key, client);
    }
    return client;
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
          try {
            const client = await sandboxClient(api.env, server);
            if (args.tool === undefined) {
              const listed = await client.listTools();
              return { output: text(listed.map((t) => `${t.name}: ${t.description ?? ""}\n${JSON.stringify(t.inputSchema)}`).join("\n\n")) };
            }
            const result = await client.callTool(args.tool, (args.arguments ?? {}), {
              signal: context.abortSignal,
            });
            return { output: toLlmContent(result), isError: result.isError === true };
          } catch (error) {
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
      for (const client of sandboxClients.values()) await (await client.catch(() => undefined))?.close();
    },
  };
}
