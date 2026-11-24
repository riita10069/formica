// テストのための小さな MCP サーバー。stdio で一行に一つの JSON-RPC を話し、echo と fail の道具を出す。
let buffer = "";
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const tools = [
  { name: "echo", description: "Echo the text", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
  { name: "fail", description: "Always fails", inputSchema: { type: "object", properties: {} } },
];
process.stdin.on("data", (chunk) => {
  buffer += chunk.toString();
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (line.trim() === "") continue;
    const { id, method, params } = JSON.parse(line);
    if (id === undefined) continue;
    if (method === "initialize") {
      send({ jsonrpc: "2.0", id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } } });
    } else if (method === "tools/list") {
      send({ jsonrpc: "2.0", id, result: { tools } });
    } else if (method === "tools/call") {
      const { name, arguments: args } = params;
      if (name === "echo") send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `echo: ${args.text}` }] } });
      else send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: "failed on purpose" }], isError: true } });
    } else {
      send({ jsonrpc: "2.0", id, result: {} });
    }
  }
});
