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
  assert.equal(rNetErr.error, "NETWORK");
  assert.match(rNetErr.reply, /redirect mode is error/);
});

test("CockpitBridge cancels response bodies on early Content-Length oversize and HTTP error exits", async () => {
  let clCancelled = false;
  let httpErrCancelled = false;
  let nextResp;

  const bridge = new CockpitBridge({
    endpoint: "http://127.0.0.1:11434/api/chat",
    maxResponseBytes: 4096,
    fetchFn: async () => nextResp(),
  });

  nextResp = () => {
    const stream = new ReadableStream({
      cancel() {
        clCancelled = true;
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-length": "8192", "content-type": "text/plain" },
    });
  };
  const oversizeRes = await bridge.query({ prompt: "oversize" }, { tabCount: 1, spaceCount: 1 });
  assert.equal(oversizeRes.ok, false);
  assert.equal(oversizeRes.error, "RESPONSE_TOO_LARGE");
  assert.equal(oversizeRes.reply, "Loopback response exceeded 4 KiB cap.");
  assert.equal(clCancelled, true, "declared Content-Length > maxResponseBytes must cancel response.body");

  nextResp = () => {
    const stream = new ReadableStream({
      cancel() {
        httpErrCancelled = true;
      },
    });
    return new Response(stream, { status: 502 });
  };
  const errRes = await bridge.query({ prompt: "bad gateway" }, { tabCount: 1, spaceCount: 1 });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.error, "HTTP_502");
  assert.equal(httpErrCancelled, true, "non-OK HTTP response must cancel response.body");
});

test("CockpitBridge supports Ollama /api/chat, /api/generate, non-streaming text(), empty/invalid JSON fallbacks, and timeout abort", async () => {
  let nextResp;
  let modeDelay = false;

  const bridge = new CockpitBridge({
    endpoint: "http://127.0.0.1:11434/api/chat",
    timeoutMs: 30,
    fetchFn: async (_url, init) => {
      if (modeDelay) {
        return await new Promise((_resolve, reject) => {
          const hold = setTimeout(() => {}, 1000);
          init.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(hold);
              reject(init.signal.reason ?? new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );
        });
      }
      return nextResp();
    },
  });
  const ctx = { tabCount: 1, spaceCount: 1 };

  // Ollama /api/chat: { message: { content } }
  nextResp = () =>
    new Response(JSON.stringify({ message: { role: "assistant", content: "  Ollama chat answer  " } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  const chatRes = await bridge.query({ prompt: "chat" }, ctx);
  assert.equal(chatRes.ok, true);
  assert.equal(chatRes.reply, "Ollama chat answer");

  // Ollama /api/generate: { response }
  nextResp = () =>
    new Response(JSON.stringify({ response: "  Ollama generate answer  " }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  const genRes = await bridge.query({ prompt: "gen" }, ctx);
  assert.equal(genRes.ok, true);
  assert.equal(genRes.reply, "Ollama generate answer");

  // Non-streaming response.text() fallback
  nextResp = () => ({
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "text/plain" }),
    body: null,
    async text() {
      return "Non-streaming fallback text";
    },
  });
  const textRes = await bridge.query({ prompt: "text" }, ctx);
  assert.equal(textRes.ok, true);
  assert.equal(textRes.reply, "Non-streaming fallback text");

  // Empty body fallback
  nextResp = () => new Response("   \n\t ", { status: 200, headers: { "content-type": "text/plain" } });
  const emptyRes = await bridge.query({ prompt: "empty" }, ctx);
  assert.equal(emptyRes.ok, true);
  assert.equal(emptyRes.reply, "(empty response from loopback endpoint)");

  // Invalid JSON and JSON null fallback
  nextResp = () => new Response("{not valid json", { status: 200, headers: { "content-type": "application/json" } });
  const badJsonRes = await bridge.query({ prompt: "bad-json" }, ctx);
  assert.equal(badJsonRes.ok, true);
  assert.equal(badJsonRes.reply, "{not valid json");

  nextResp = () => new Response("null", { status: 200, headers: { "content-type": "application/json" } });
  const nullJsonRes = await bridge.query({ prompt: "null-json" }, ctx);
  assert.equal(nullJsonRes.ok, true);
  assert.equal(nullJsonRes.reply, "null");

  // Timeout abort via AbortSignal.timeout
  modeDelay = true;
  const timeoutRes = await bridge.query({ prompt: "slow" }, ctx);
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.error, "TIMEOUT");
  assert.match(timeoutRes.reply, /timeout|abort/i);
});

test("CockpitBridge enforces per-window in-flight cancellation via superseding query, abortWindow, and abortAll", async () => {
  const pending = [];
  const bridge = new CockpitBridge({
    endpoint: "http://127.0.0.1:11434/api/chat",
    timeoutMs: 5000,
    fetchFn: async (_url, init) => {
      const body = JSON.parse(String(init.body));
      if (body.prompt.startsWith("wait:")) {
        return await new Promise((_resolve, reject) => {
          const entry = { prompt: body.prompt, signal: init.signal };
          pending.push(entry);
          init.signal.addEventListener(
            "abort",
            () => reject(init.signal.reason ?? new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      }
      return new Response(JSON.stringify({ reply: `ok:${body.prompt}` }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  // Start slow request on window 1 and window 2
  const w1First = bridge.query({ prompt: "wait:w1", windowId: 1 }, { windowId: 1, tabCount: 1, spaceCount: 1 });
  const w2First = bridge.query({ prompt: "wait:w2", windowId: 2 }, { windowId: 2, tabCount: 1, spaceCount: 1 });
  await Promise.resolve();
  assert.equal(pending.length, 2);

  // Superseding query on window 1 aborts window 1's first request without aborting window 2
  const w1Second = await bridge.query({ prompt: "fast:w1", windowId: 1 }, { windowId: 1, tabCount: 1, spaceCount: 1 });
  assert.equal(w1Second.ok, true);
  assert.equal(w1Second.reply, "ok:fast:w1");
  assert.equal(pending[0].signal.aborted, true, "superseding query on window 1 must abort prior in-flight request");
  assert.equal(pending[1].signal.aborted, false, "window 2 request must remain active");

  const w1FirstRes = await w1First;
  assert.equal(w1FirstRes.ok, false);
  assert.equal(w1FirstRes.error, "ABORTED");

  // abortWindow(2) aborts window 2
  bridge.abortWindow(2);
  assert.equal(pending[1].signal.aborted, true);
  const w2FirstRes = await w2First;
  assert.equal(w2FirstRes.ok, false);
  assert.equal(w2FirstRes.error, "ABORTED");

  // abortAll() aborts all active requests across windows
  const w3 = bridge.query({ prompt: "wait:w3", windowId: 3 }, { windowId: 3, tabCount: 1, spaceCount: 1 });
  const wGlobal = bridge.query({ prompt: "wait:global" }, { tabCount: 1, spaceCount: 1 });
  await Promise.resolve();
  bridge.abortAll();
  const [w3Res, wGlobalRes] = await Promise.all([w3, wGlobal]);
  assert.equal(w3Res.ok, false);
  assert.equal(wGlobalRes.ok, false);
});

test("CockpitBridge redacts endpoint query/hash in getStatus, handles case-insensitive schemes, and truncates /spaces >20", async () => {
  const fetchedUrls = [];
  const bridge = new CockpitBridge({
    endpoint: "http://127.0.0.1:11434/api/chat?apiKey=secret123#section",
    fetchFn: async (url) => {
      fetchedUrls.push(String(url));
      return new Response(JSON.stringify({ reply: "ok" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });

  const status = bridge.getStatus();
  assert.equal(status.mode, "loopback");
  assert.equal(status.endpoint, "http://127.0.0.1:11434/api/chat");

  const statusCmd = await bridge.query({ prompt: "/status" }, { url: "CAIRN://home", tabCount: 1, spaceCount: 1 });
  assert.equal(statusCmd.ok, true);
  assert.equal(statusCmd.reply.includes("secret123"), false);
  assert.equal(statusCmd.reply.includes("#section"), false);
  assert.match(statusCmd.reply, /Active Origin: cairn:\/\/internal/);

  // Full validated href is still used internally for fetch
  const live = await bridge.query({ prompt: "hi" }, { url: "Cairn-UI://shell/cockpit.html", tabCount: 1, spaceCount: 1 });
  assert.equal(live.ok, true);
  assert.equal(fetchedUrls[0], "http://127.0.0.1:11434/api/chat?apiKey=secret123#section");

  // Case-insensitive about: with control characters and >64 char cap
  const aboutShort = await bridge.query(
    { prompt: "/status" },
    { url: "ABOUT:blank\r\n\x07?foo=1#bar", tabCount: 1, spaceCount: 1 },
  );
  assert.match(aboutShort.reply, /Active Origin: about:blank\n/);

  const longAbout = `ABOUT:${"z".repeat(100)}`;
  const aboutLong = await bridge.query({ prompt: "/status" }, { url: longAbout, tabCount: 1, spaceCount: 1 });
  const originLine = aboutLong.reply.split("\n").find((l) => l.startsWith("Active Origin: "));
  assert.ok(originLine);
  const originVal = originLine.slice("Active Origin: ".length);
  assert.equal(originVal.startsWith("about:"), true);
  assert.equal(originVal.length, 64);

  // /spaces truncates >20 entries with "...and N more"
  const manySpaces = Array.from({ length: 25 }, (_, i) => ({
    name: `Space ${i + 1}`,
    isolation: "shared",
    status: "idle",
    tabCount: 1,
  }));
  const spacesRes = await bridge.query({ prompt: "/spaces" }, { tabCount: 25, spaceCount: 25, spaces: manySpaces });
  assert.equal(spacesRes.ok, true);
  assert.match(spacesRes.reply, /TaskSpaces \(25\):/);
  assert.match(spacesRes.reply, /\.\.\.and 5 more/);
  assert.equal(spacesRes.reply.includes("Space 21"), false);
});

test("CockpitBridge hardens slash+@ endpoints, timeoutMs clamping, untrusted req.windowId, concurrent global keys, and HTTP-200 error payloads", async () => {
  for (const malformed of [
    "http:///@127.0.0.1:8080",
    "http:/\\@127.0.0.1:8080",
    "https://///user@localhost:8443",
    "http://127.0.0.1:8080\t/api",
  ]) {
    const res = validateLoopbackEndpoint(malformed);
    assert.equal(res.valid, false, `must reject ${malformed}`);
  }

  // Invalid timeoutMs (NaN, <=0) must clamp safely without throwing or leaking inFlight
  const badTimeoutBridge = new CockpitBridge({
    endpoint: "http://127.0.0.1:11434/api/chat",
    timeoutMs: Number.NaN,
    fetchFn: async () => new Response(JSON.stringify({ choices: [{ text: "Legacy completion" }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  });
  const legacyRes = await badTimeoutBridge.query({ prompt: "legacy" }, { tabCount: 1, spaceCount: 1 });
  assert.equal(legacyRes.ok, true);
  assert.equal(legacyRes.reply, "Legacy completion");

  // HTTP 200 structured { error } payloads must surface as ok:false ENDPOINT_ERROR
  for (const errBody of [
    { error: { message: "Model not loaded" } },
    { error: "Rate limited" },
  ]) {
    const errBridge = new CockpitBridge({
      endpoint: "http://127.0.0.1:11434/api/chat",
      fetchFn: async () => new Response(JSON.stringify(errBody), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    });
    const res = await errBridge.query({ prompt: "test" }, { tabCount: 1, spaceCount: 1 });
    assert.equal(res.ok, false);
    assert.equal(res.error, "ENDPOINT_ERROR");
  }

  // Whitespace/control-only url falls back to origin
  const originBridge = new CockpitBridge({ env: {} });
  const originStatus = await originBridge.query(
    { prompt: "/status" },
    { url: "  \r\n\t\x07 ", origin: "https://user:pw@docs.example.com:8443/a?token=1", tabCount: 1, spaceCount: 1 },
  );
  assert.match(originStatus.reply, /Active Origin: https:\/\/docs\.example\.com:8443/);

  // Untrusted req.windowId must not cancel window 1, and concurrent global queries must not cancel each other
  const signals = [];
  const resolvers = [];
  const concurrentBridge = new CockpitBridge({
    endpoint: "http://127.0.0.1:11434/api/chat",
    timeoutMs: 5000,
    fetchFn: async (_url, init) => {
      signals.push(init.signal);
      return await new Promise((resolve) => {
        resolvers.push(resolve);
      });
    },
  });
  const w1 = concurrentBridge.query({ prompt: "w1" }, { windowId: 1, tabCount: 1, spaceCount: 1 });
  const spoofed = concurrentBridge.query({ prompt: "spoof", windowId: 1 }, { tabCount: 1, spaceCount: 1 });
  const g2 = concurrentBridge.query({ prompt: "g2" }, { tabCount: 1, spaceCount: 1 });
  await Promise.resolve();
  assert.equal(signals.length, 3);
  assert.equal(signals[0].aborted, false, "spoofed req.windowId must not abort window 1");
  assert.equal(signals[1].aborted, false, "second global query must not abort first global query");
  assert.equal(signals[2].aborted, false);
  for (const r of resolvers) {
    r(new Response(JSON.stringify({ reply: "ok" }), { status: 200, headers: { "content-type": "application/json" } }));
  }
  const [rW1, rSpoof, rG2] = await Promise.all([w1, spoofed, g2]);
  assert.equal(rW1.ok && rSpoof.ok && rG2.ok, true);
});

test("CockpitBridge clamps invalid maxResponseBytes, catches primitive errors, and strips ANSI/control characters", async () => {
  // Invalid maxResponseBytes (NaN, Infinity, 0, -1, 0.5) must clamp to MAX_RESPONSE_BYTES
  for (const badCap of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 0.5]) {
    const capBridge = new CockpitBridge({
      endpoint: "http://127.0.0.1:11434/api/chat",
      maxResponseBytes: badCap,
      fetchFn: async () => new Response(JSON.stringify({ reply: "ok" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    });
    const okRes = await capBridge.query({ prompt: "cap-check" }, { tabCount: 1, spaceCount: 1 });
    assert.equal(okRes.ok, true, `invalid maxResponseBytes=${String(badCap)} should fall back safely`);
    assert.equal(okRes.reply, "ok");
  }

  const overCapBridge = new CockpitBridge({
    endpoint: "http://127.0.0.1:11434/api/chat",
    maxResponseBytes: -10,
    fetchFn: async () => new Response("A".repeat(MAX_RESPONSE_BYTES + 1), { status: 200 }),
  });
  const tooLarge = await overCapBridge.query({ prompt: "over" }, { tabCount: 1, spaceCount: 1 });
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.error, "RESPONSE_TOO_LARGE");
  assert.equal(tooLarge.reply, "Loopback response exceeded 256 KiB cap.");

  // Primitive truthy errors ({"error": 500}, {"error": true}) must surface as ENDPOINT_ERROR
  for (const errPayload of [{ error: 500 }, { error: true }]) {
    const primErrBridge = new CockpitBridge({
      endpoint: "http://127.0.0.1:11434/api/chat",
      fetchFn: async () => new Response(JSON.stringify(errPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    });
    const res = await primErrBridge.query({ prompt: "err" }, { tabCount: 1, spaceCount: 1 });
    assert.equal(res.ok, false);
    assert.equal(res.error, "ENDPOINT_ERROR");
  }

  // Falsy/empty error values must not trigger ENDPOINT_ERROR
  for (const okPayload of [{ error: false, reply: "ok-false" }, { error: "   ", reply: "ok-blank" }]) {
    const okBridge = new CockpitBridge({
      endpoint: "http://127.0.0.1:11434/api/chat",
      fetchFn: async () => new Response(JSON.stringify(okPayload), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    });
    const res = await okBridge.query({ prompt: "ok" }, { tabCount: 1, spaceCount: 1 });
    assert.equal(res.ok, true);
    assert.equal(res.reply, okPayload.reply);
  }

  // ANSI escape \x1b and all C0/DEL control chars must be stripped from sanitized text fields
  let sentBody = "";
  const ansiBridge = new CockpitBridge({
    endpoint: "http://127.0.0.1:11434/api/chat",
    fetchFn: async (_url, init) => {
      sentBody = String(init.body);
      return new Response(JSON.stringify({ reply: "clean" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const ansiTabs = await ansiBridge.query(
    { prompt: "/tabs" },
    {
      tabCount: 1,
      spaceCount: 1,
      tabs: [{ title: "\x1b[31mRed\x07\x7fTitle\x1b[0m", url: "https://example.com", active: true }],
    },
  );
  assert.equal(/[\x00-\x1f\x7f]/.test(ansiTabs.reply.replace(/\n/g, "")), false);
  assert.match(ansiTabs.reply, /\[31mRed Title/);

  await ansiBridge.query(
    { prompt: "summarize" },
    { title: "Doc\x1b[32mTitle\x7fHere", url: "https://example.com", tabCount: 1, spaceCount: 1 },
  );
  const parsedSent = JSON.parse(sentBody);
  assert.equal(/[\x00-\x1f\x7f]/.test(parsedSent.context.title), false);
});
