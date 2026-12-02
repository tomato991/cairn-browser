// End-to-end MCP smoke test: spawn `ego-browser mcp`, drive the protocol over
// pipes, and exercise snapshot -> act -> network -> body on a real page.
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cli = new URL("../dist/out/index.js", import.meta.url).pathname;
const server = createServer((req, res) => {
  if (req.url === "/page")
    return res.end(`<!doctype html><button id=add>Add item</button>
<script>document.getElementById('add').onclick=()=>fetch('/api/items').then(r=>r.json())</script>`);
  if (req.url === "/api/items") {
    res.setHeader("content-type", "application/json");
    return res.end(JSON.stringify({ items: [1, 2, 3, 4, 5] }));
  }
  res.statusCode = 404;
  res.end("nope");
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const root = await mkdtemp(join(tmpdir(), "mcp-e2e-"));
const env = {
  ...process.env,
  EGO_LINUX: "1",
  EGO_LINUX_HEADLESS: "1",
  EGO_LINUX_STATE_DIR: join(root, "linux"),
  EGO_BROWSER_STATE_DIR: join(root, "state"),
  EGO_BROWSER_AGENT_WORKSPACE: join(root, "workspace"),
  EGO_CHROME_PROXY: "http://127.0.0.1:9",
  EGO_CHROME_PROXY_BYPASS: "127.0.0.1,localhost",
};
const child = spawn(process.execPath, [cli, "mcp", "--stdio"], {
  env,
  stdio: ["pipe", "pipe", "pipe"],
});
let buffer = "";
let stderr = "";
const frames = [];
const waiters = new Map();
child.stdout.setEncoding("utf8");
child.stderr.setEncoding("utf8");
child.stderr.on("data", (chunk) => (stderr += chunk));
child.stdout.on("data", (chunk) => {
  buffer += chunk;
  const lines = buffer.split("\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      throw new Error(`non JSON-RPC stdout line: ${line.slice(0, 200)}`);
    }
    frames.push(message);
    const waiter = waiters.get(message.id);
    if (waiter) {
      waiters.delete(message.id);
      waiter(message);
    }
  }
});
let nextId = 1;
function request(method, params) {
  const id = nextId++;
  const promise = new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`timeout: ${method}`)),
      60_000,
    );
    waiters.set(id, (message) => {
      clearTimeout(timer);
      resolve(message);
    });
  });
  child.stdin.write(
    `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`,
  );
  return promise;
}
function notify(method, params) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
}
function tool(name, args) {
  return request("tools/call", { name, arguments: args });
}
function toolText(message) {
  if (message.error) throw new Error(JSON.stringify(message.error));
  if (message.result?.isError)
    throw new Error(message.result.content?.[0]?.text ?? "tool failed");
  return message.result?.content?.[0]?.text ?? "";
}
try {
  const initialize = await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-e2e", version: "1" },
  });
  notify("notifications/initialized", {});
  const tools = await request("tools/list", {});
  const use = toolText(
    await tool("task_space", { action: "use", name: "mcp-e2e" }),
  );
  toolText(await tool("navigate", { url: `${base}/page` }));
  const snapshot = toolText(await tool("snapshot", { mode: "interactive" }));
  const ref = /button "Add item" \[ref=(\d+)\]/.exec(snapshot)?.[1];
  if (!ref)
    throw new Error(`no button ref in snapshot: ${snapshot.slice(0, 300)}`);
  toolText(await tool("act", { kind: "click", target: `@${ref}` }));
  toolText(await tool("wait", { for: "settle", timeout: 5000 }));
  const list = JSON.parse(
    toolText(
      await tool("network", {
        op: "list",
        filter: { urlIncludes: "/api/items" },
      }),
    ).replace(/^\[untrusted page content\]\nnetwork:\n/, ""),
  );
  if (!list.entries.length) throw new Error("network list is empty");
  const index = Math.max(
    0,
    list.entries.findIndex((line) => / 200 /.test(line)),
  );
  const bodyText = toolText(
    await tool("network", { op: "body", id: list.ids[index] }),
  );
  const bodyJson = /\njson: (.+)$/.exec(bodyText)?.[1];
  const json = bodyJson ? JSON.parse(bodyJson) : null;
  if (
    !json ||
    JSON.stringify(json) !== JSON.stringify({ items: [1, 2, 3, 4, 5] })
  )
    throw new Error(`unexpected body: ${bodyText.slice(0, 300)}`);
  const screenshot = JSON.parse(await toolText(await tool("screenshot", {})));
  if (!screenshot.path || !screenshot.bytes)
    throw new Error(`screenshot failed: ${JSON.stringify(screenshot)}`);
  const pdf = JSON.parse(await toolText(await tool("pdf", {})));
  if (!pdf.path || !pdf.bytes)
    throw new Error(`pdf failed: ${JSON.stringify(pdf)}`);
  toolText(await tool("task_space", { action: "finish" }));
  console.log(
    JSON.stringify(
      {
        protocolVersion: initialize.result.protocolVersion,
        tools: tools.result.tools.length,
        use,
        snapshotTokens: snapshot.length,
        clickedRef: ref,
        networkEntries: list.entries.length,
        bodyJson: json,
        screenshot: { bytes: screenshot.bytes, width: screenshot.width },
        pdfBytes: pdf.bytes,
        stdoutFrames: frames.length,
      },
      null,
      2,
    ),
  );
} finally {
  child.stdin.end();
  await new Promise((resolve) => child.once("close", resolve));
  const stop = spawn(process.execPath, [cli, "stop"], { env, stdio: "ignore" });
  await new Promise((resolve) => stop.once("close", resolve));
  server.close();
  if (stderr.trim()) console.error(stderr.trim().slice(-2000));
}
