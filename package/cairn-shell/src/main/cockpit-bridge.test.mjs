import assert from "node:assert/strict";
import test from "node:test";
import {
  CockpitBridge,
  MAX_PROMPT_BYTES,
  MAX_RESPONSE_BYTES,
  validateLoopbackEndpoint,
} from "../../dist/lib/cockpit-bridge.mjs";

test("validateLoopbackEndpoint accepts strict loopback HTTP(S) URLs and rejects all SSRF/credential/non-loopback vectors", () => {
  for (const valid of [
    "http://127.0.0.1:8080",
    "https://127.0.0.1:8443/v1/chat",
    "http://localhost:11434/api/chat",
    "http://[::1]:8080/chat",
    "http://[0:0:0:0:0:0:0:1]:8080/chat",
  ]) {
    const res = validateLoopbackEndpoint(valid);
    assert.equal(res.valid, true, `expected valid for ${valid}: ${res.reason}`);
    assert.ok(res.endpoint);
  }

  for (const invalid of [
    "",
    "   ",
    undefined,
    "not-a-url",
    "http://0.0.0.0:8080",
    "http://192.168.1.1:8080",
    "http://10.0.0.1:8080",
    "http://169.254.169.254/latest/meta-data",
    "https://example.com/api",
    "http://localhost.evil.com:8080",
    "http://127.0.0.2:8080",
    "http://[::ffff:127.0.0.1]:8080",
    "http://user:pass@127.0.0.1:8080",
    "http://user@localhost:8080",
    "http://@127.0.0.1:8080",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "ws://127.0.0.1:8080",
    "http://127.0.0.1:8080\r\nX-Inject: 1",
  ]) {
    const res = validateLoopbackEndpoint(invalid);
    assert.equal(res.valid, false, `expected rejection for ${String(invalid)}`);
    assert.equal(res.endpoint, null);
  }
});

test("CockpitBridge offline mode handles slash commands and guidance with 0 network calls", async () => {
  let fetchCalls = 0;
  const bridge = new CockpitBridge({
    env: {},
    fetchFn: async () => {
      fetchCalls += 1;
      throw new Error("should not fetch in offline mode");
    },
  });

  assert.deepEqual(bridge.getStatus().mode, "offline");
  assert.equal(bridge.getStatus().endpoint, null);

  const ctx = {
    title: "Secret Page",
    url: "https://user:pass@app.example.com:8443/dashboard?token=supersecret#frag",
    tabCount: 2,
    spaceCount: 1,
    activeSpaceName: "Default",
    resolvedTheme: "dark",
    tabs: [
      { title: "Secret Page", url: "https://user:pass@app.example.com:8443/dashboard?token=supersecret", active: true },
      { title: "Docs", url: "https://docs.cairn.dev/guide?ref=1", active: false },
    ],
    spaces: [{ name: "Default", isolation: "shared", status: "idle", tabCount: 2 }],
  };

  const help = await bridge.query({ prompt: "/help" }, ctx);
  assert.equal(help.ok, true);
  assert.equal(help.mode, "offline");
  assert.match(help.reply, /\/status/);
  assert.match(help.reply, /\/theme/);

  const status = await bridge.query({ prompt: "/status" }, ctx);
  assert.equal(status.ok, true);
  assert.match(status.reply, /https:\/\/app\.example\.com:8443/);
  assert.equal(status.reply.includes("supersecret"), false);
  assert.equal(status.reply.includes("user:pass"), false);

  const tabs = await bridge.query({ prompt: "/tabs" }, ctx);
  assert.equal(tabs.ok, true);
  assert.match(tabs.reply, /https:\/\/app\.example\.com:8443/);
  assert.equal(tabs.reply.includes("supersecret"), false);

  const spaces = await bridge.query({ prompt: "/spaces" }, ctx);
  assert.equal(spaces.ok, true);
  assert.match(spaces.reply, /Default \[shared, idle, 2 tab\(s\)\]/);

  const themeOk = await bridge.query({ prompt: "/theme paper" }, ctx);
  assert.equal(themeOk.ok, true);
  assert.deepEqual(themeOk.action, { type: "setTheme", theme: "paper" });

  const themeAlias = await bridge.query({ prompt: "/theme obsidian" }, ctx);
  assert.equal(themeAlias.ok, true);
  assert.deepEqual(themeAlias.action, { type: "setTheme", theme: "dark" });

  const themeBad = await bridge.query({ prompt: "/theme evil-theme" }, ctx);
  assert.equal(themeBad.ok, false);
  assert.equal(themeBad.error, "INVALID_THEME");
  assert.equal(themeBad.action, undefined);

  const guidance = await bridge.query({ prompt: "summarize this page" }, ctx);
  assert.equal(guidance.ok, true);
  assert.equal(guidance.mode, "offline");
  assert.match(guidance.reply, /2 tab\(s\), 1 space\(s\)/);
  assert.match(guidance.reply, /https:\/\/app\.example\.com:8443/);
  assert.match(guidance.reply, /CAIRN_COCKPIT_ENDPOINT/);
  assert.equal(guidance.reply.includes("supersecret"), false);

  const emptyPrompt = await bridge.query({ prompt: "   " }, ctx);
  assert.equal(emptyPrompt.ok, false);
  assert.equal(emptyPrompt.error, "INVALID_PROMPT");

  const oversizedPrompt = await bridge.query({ prompt: "x".repeat(MAX_PROMPT_BYTES + 1) }, ctx);
  assert.equal(oversizedPrompt.ok, false);
  assert.equal(oversizedPrompt.error, "INVALID_PROMPT");

  assert.equal(fetchCalls, 0);
});

test("CockpitBridge blocked mode fails closed with 0 network calls on non-loopback or credentialed endpoints", async () => {
  let fetchCalls = 0;
  const fetchFn = async () => {
    fetchCalls += 1;
    throw new Error("must not invoke fetch in blocked mode");
  };

  for (const badEndpoint of [
    "https://evil.example.com/v1/chat",
    "http://0.0.0.0:8080/chat",
    "http://192.168.1.50:8080/chat",
    "http://admin:secret@127.0.0.1:8080/chat",
  ]) {
    const bridge = new CockpitBridge({ env: { CAIRN_COCKPIT_ENDPOINT: badEndpoint }, fetchFn });
    const st = bridge.getStatus();
    assert.equal(st.mode, "blocked");
    assert.equal(st.endpoint, null);

    const res = await bridge.query({ prompt: "hello" }, { tabCount: 1, spaceCount: 1 });
    assert.equal(res.ok, false);
    assert.equal(res.mode, "blocked");
    assert.equal(res.error, "ENDPOINT_BLOCKED");

    // Local slash commands remain available even when endpoint is blocked.
    const help = await bridge.query({ prompt: "/help" }, { tabCount: 1, spaceCount: 1 });
    assert.equal(help.ok, true);
    assert.equal(help.mode, "blocked");
  }
  assert.equal(fetchCalls, 0);
});

test("CockpitBridge loopback mode enforces redirect:error, sanitizes context, parses formats, and caps 256 KiB responses", async () => {
  const captured = [];
  let nextResponse = () => new Response(JSON.stringify({ reply: "Loopback reply ok" }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

  const bridge = new CockpitBridge({
    env: { CAIRN_COCKPIT_ENDPOINT: "http://127.0.0.1:11434/api/chat" },
    fetchFn: async (url, init) => {
      captured.push({ url, init });
      return nextResponse();
    },
  });

  assert.equal(bridge.getStatus().mode, "loopback");

  const ctx = {
    title: "Release\nNotes\t2026",
    url: "https://alice:pw@internal.corp:8443/docs/spec?session=cookie123#sec",
    tabCount: 3,
    spaceCount: 2,
  };

  const r1 = await bridge.query({ prompt: "Explain this page" }, ctx);
  assert.equal(r1.ok, true);
  assert.equal(r1.mode, "loopback");
  assert.equal(r1.reply, "Loopback reply ok");

  assert.equal(captured.length, 1);
  assert.equal(captured[0].url, "http://127.0.0.1:11434/api/chat");
  assert.equal(captured[0].init.method, "POST");
  assert.equal(captured[0].init.redirect, "error");
  assert.ok(captured[0].init.signal);
  assert.equal(captured[0].init.headers.authorization, undefined);
  assert.equal(captured[0].init.headers.cookie, undefined);
  const body = JSON.parse(captured[0].init.body);
  assert.deepEqual(body, {
    prompt: "Explain this page",
    context: {
      title: "Release Notes 2026",
      origin: "https://internal.corp:8443",
      tabCount: 3,
      spaceCount: 2,
    },
  });
  assert.equal(captured[0].init.body.includes("cookie123"), false);
  assert.equal(captured[0].init.body.includes("alice:pw"), false);

  // OpenAI-compatible choices[0].message.content + plain text formats
  nextResponse = () => new Response(JSON.stringify({ choices: [{ message: { content: "Choice content" } }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
  const r2 = await bridge.query({ prompt: "Choices format" }, ctx);
  assert.equal(r2.ok, true);
  assert.equal(r2.reply, "Choice content");

  nextResponse = () => new Response("Plain UTF-8 response", {
    status: 200,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
  const r3 = await bridge.query({ prompt: "Plain format" }, ctx);
  assert.equal(r3.ok, true);
  assert.equal(r3.reply, "Plain UTF-8 response");

  // Enforce MAX_RESPONSE_BYTES (256 KiB) cap via streaming ReadableStream
  nextResponse = () => {
    const overChunk = new Uint8Array(MAX_RESPONSE_BYTES + 128).fill(65);
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(overChunk);
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { "content-type": "text/plain" } });
  };
  const rLarge = await bridge.query({ prompt: "Too big" }, ctx);
  assert.equal(rLarge.ok, false);
  assert.equal(rLarge.error, "RESPONSE_TOO_LARGE");

  // Exact boundary MAX_RESPONSE_BYTES succeeds
  nextResponse = () => new Response("A".repeat(MAX_RESPONSE_BYTES), { status: 200 });
  const rExact = await bridge.query({ prompt: "Exact limit" }, ctx);
  assert.equal(rExact.ok, true);
  assert.equal(rExact.reply.length, MAX_RESPONSE_BYTES);

  // HTTP error status and redirect/network failure handling
  nextResponse = () => new Response("bad gateway", { status: 502 });
  const rHttpErr = await bridge.query({ prompt: "Server fail" }, ctx);
  assert.equal(rHttpErr.ok, false);
  assert.equal(rHttpErr.error, "HTTP_502");

  nextResponse = () => {
    throw new TypeError("redirect mode is error");
  };
  const rNetErr = await bridge.query({ prompt: "Redirect attempted" }, ctx);
  assert.equal(rNetErr.ok, false);
  assert.equal(rNetErr.error, "BRIDGE_ERROR");
  assert.match(rNetErr.reply, /redirect mode is error/);
});
