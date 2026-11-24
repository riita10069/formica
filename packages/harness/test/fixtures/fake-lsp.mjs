// テストのための小さな LSP サーバー。ERROR_HERE を含む行を診断にし、function の定義と、語の出てくる場所を返す。
let buffer = Buffer.alloc(0);
const docs = new Map();
const send = (message) => {
  const body = Buffer.from(JSON.stringify(message));
  process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
  process.stdout.write(body);
};
const wordAt = (text, line, character) => {
  const row = text.split("\n")[line] ?? "";
  const left = row.slice(0, character).match(/[A-Za-z_]\w*$/)?.[0] ?? "";
  const right = row.slice(character).match(/^\w*/)?.[0] ?? "";
  return left + right;
};
const publish = (uri) => {
  const text = docs.get(uri) ?? "";
  const diagnostics = text.split("\n").flatMap((row, line) =>
    row.includes("ERROR_HERE")
      ? [{ range: { start: { line, character: 0 }, end: { line, character: row.length } }, severity: 1, message: "found ERROR_HERE" }]
      : [],
  );
  send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, diagnostics } });
};
const handle = (message) => {
  const { id, method, params } = message;
  if (method === "initialize") return send({ jsonrpc: "2.0", id, result: { capabilities: { definitionProvider: true, referencesProvider: true } } });
  if (method === "textDocument/didOpen") {
    docs.set(params.textDocument.uri, params.textDocument.text);
    return publish(params.textDocument.uri);
  }
  if (method === "textDocument/didChange") {
    docs.set(params.textDocument.uri, params.contentChanges.at(-1).text);
    return publish(params.textDocument.uri);
  }
  if (method === "textDocument/definition" || method === "textDocument/references") {
    const uri = params.textDocument.uri;
    const text = docs.get(uri) ?? "";
    const word = wordAt(text, params.position.line, params.position.character);
    const rows = text.split("\n");
    const hits = rows.flatMap((row, line) => {
      const column = row.indexOf(word);
      if (column < 0) return [];
      if (method === "textDocument/definition" && !row.includes(`function ${word}`)) return [];
      return [{ uri, range: { start: { line, character: column }, end: { line, character: column + word.length } } }];
    });
    return send({ jsonrpc: "2.0", id, result: hits });
  }
  if (method === "shutdown") return send({ jsonrpc: "2.0", id, result: null });
  if (method === "exit") process.exit(0);
  if (id !== undefined) send({ jsonrpc: "2.0", id, result: null });
};
process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (true) {
    const end = buffer.indexOf("\r\n\r\n");
    if (end < 0) return;
    const length = Number(/Content-Length:\s*(\d+)/i.exec(buffer.subarray(0, end).toString())?.[1]);
    if (buffer.length < end + 4 + length) return;
    const body = buffer.subarray(end + 4, end + 4 + length).toString();
    buffer = buffer.subarray(end + 4 + length);
    handle(JSON.parse(body));
  }
});
