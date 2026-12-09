// Scripted language server for client tests. argv[2] picks a behavior.
// Each frame is written in two pieces so the client's framing is exercised.

const scenario = process.argv[2] ?? "publish";

async function send(msg: unknown): Promise<void> {
  const body = Buffer.from(JSON.stringify({ jsonrpc: "2.0", ...(msg as object) }), "utf8");
  process.stdout.write(`Content-Length: ${body.length}\r\n`);
  await Bun.sleep(1);
  process.stdout.write(Buffer.concat([Buffer.from("\r\n"), body]));
}

const sleep = (ms: number) => Bun.sleep(ms);
const diag = (message: string, severity: number, line = 2, character = 4) => ({
  range: { start: { line, character }, end: { line, character: character + 1 } },
  severity,
  message,
  source: "fake",
  code: "E1",
});

async function onOpen(uri: string): Promise<void> {
  const publish = (diagnostics: unknown[], target = uri) =>
    send({ method: "textDocument/publishDiagnostics", params: { uri: target, diagnostics } });
  if (scenario === "publish") {
    await publish([diag("bad thing — 坏", 1), diag("meh", 2, 0, 0), diag("fyi", 4, 1, 1)]);
  } else if (scenario === "clean") {
    await publish([]);
  } else if (scenario === "progress") {
    // Empty publish first, the real answer only after indexing ends.
    await publish([]);
    await send({ method: "$/progress", params: { token: "idx", value: { kind: "begin", title: "indexing" } } });
    await sleep(400);
    await publish([diag("found after indexing", 1)]);
    await send({ method: "$/progress", params: { token: "idx", value: { kind: "end" } } });
  } else if (scenario === "needs-config") {
    // Refuses to publish until its server-to-client request is answered.
    await send({ id: "cfg", method: "workspace/configuration", params: { items: [{}, {}] } });
  } else if (scenario === "other-file") {
    await publish([diag("not yours", 1)], "file:///somewhere/else.py");
  }
  // "hang": never publishes.
}

let uri = "";
let buf = Buffer.alloc(0);
for await (const chunk of Bun.stdin.stream()) {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const end = buf.indexOf("\r\n\r\n");
    if (end < 0) break;
    const len = Number(/Content-Length: (\d+)/.exec(buf.subarray(0, end).toString())?.[1]);
    if (buf.length < end + 4 + len) break;
    const msg = JSON.parse(buf.subarray(end + 4, end + 4 + len).toString());
    buf = buf.subarray(end + 4 + len);
    if (msg.method === "initialize") {
      if (scenario === "exit-early") process.exit(1);
      await send({ id: msg.id, result: { capabilities: {} } });
    } else if (msg.method === "textDocument/didOpen") {
      uri = msg.params.textDocument.uri;
      await onOpen(uri);
    } else if (msg.id === "cfg") {
      const ok = Array.isArray(msg.result) && msg.result.length === 2;
      await send({ method: "textDocument/publishDiagnostics", params: { uri, diagnostics: ok ? [diag("configured", 1)] : [] } });
    }
  }
}
