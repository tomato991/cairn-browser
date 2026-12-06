import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_GROUP,
  DEFAULT_TARGET_URL,
  DEFAULT_TIMEOUT_MS,
  classifyTargetProbe,
  detectRuntimeCapabilities,
  parseProbeArgs,
  probeTarget,
  probeTlsHandshake,
  runPqcProbe,
  sanitizeProxyUrl,
} from "./pqc-tls-probe.mjs";

const benchDir = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(benchDir, "../..");
const scriptPath = join(benchDir, "pqc-tls-probe.mjs");

function runCliSubprocess(args, envOverrides = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd: pkgDir,
      env: { ...process.env, ...envOverrides },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", rejectRun);
    child.on("exit", (code, signal) => {
      resolveRun({ code, signal, stdout, stderr });
    });
  });
}

test("classifyTargetProbe passes via ephemeralKeyInfo when MLKEM is reported", () => {
  const result = classifyTargetProbe({
    url: DEFAULT_TARGET_URL,
    group: DEFAULT_GROUP,
    autoResult: {
      ok: true,
      tlsVersion: "TLSv1.3",
      cipher: "TLS_AES_256_GCM_SHA384",
      ephemeralKeyInfo: { type: "KEM", name: "X25519MLKEM768" },
      issuerCN: "WE1",
      authorized: true,
      handshakeMs: 12.34,
    },
    strictPqcResult: {
      ok: true,
      tlsVersion: "TLSv1.3",
      cipher: "TLS_AES_256_GCM_SHA384",
      ephemeralKeyInfo: { type: "KEM", name: "X25519MLKEM768" },
      issuerCN: "WE1",
      authorized: true,
      handshakeMs: 11.2,
    },
  });

  assert.equal(result.status, "pass");
  assert.equal(result.evidence, "ephemeral-key-info");
  assert.equal(result.keyExchangeGroup, "X25519MLKEM768");
  assert.equal(result.pqcHybrid, true);
  assert.equal(result.tlsVersion, "TLSv1.3");
  assert.equal(result.issuerCN, "WE1");
  assert.equal(result.authorized, true);
});

test("classifyTargetProbe passes via strict-group-handshake when getEphemeralKeyInfo is empty (Node 22.23 quirk)", () => {
  const result = classifyTargetProbe({
    url: DEFAULT_TARGET_URL,
    group: DEFAULT_GROUP,
    autoResult: {
      ok: true,
      tlsVersion: "TLSv1.3",
      cipher: "TLS_AES_256_GCM_SHA384",
      ephemeralKeyInfo: {},
      issuerCN: "WE1",
      authorized: true,
      handshakeMs: 18.5,
    },
    strictPqcResult: {
      ok: true,
      tlsVersion: "TLSv1.3",
      cipher: "TLS_AES_256_GCM_SHA384",
      ephemeralKeyInfo: {},
      issuerCN: "WE1",
      authorized: true,
      handshakeMs: 16.2,
    },
  });

  assert.equal(result.status, "pass");
  assert.equal(result.evidence, "strict-group-handshake");
  assert.equal(result.keyExchangeGroup, "X25519MLKEM768");
  assert.equal(result.pqcHybrid, true);
});

test("classifyTargetProbe passes via trace-kex corroboration when ephemeralKeyInfo is empty", () => {
  const result = classifyTargetProbe({
    url: DEFAULT_TARGET_URL,
    group: DEFAULT_GROUP,
    autoResult: {
      ok: true,
      tlsVersion: "TLSv1.3",
      cipher: "TLS_AES_256_GCM_SHA384",
      ephemeralKeyInfo: {},
      issuerCN: "WE1",
      authorized: true,
      traceKex: "X25519MLKEM768",
      handshakeMs: 21.0,
    },
  });

  assert.equal(result.status, "pass");
  assert.equal(result.evidence, "trace-kex");
  assert.equal(result.keyExchangeGroup, "X25519MLKEM768");
  assert.equal(result.pqcHybrid, true);
  assert.equal(result.traceKex, "X25519MLKEM768");
});

test("classifyTargetProbe skips with server_classical_only when strict PQC alerts and classical succeeds", () => {
  const result = classifyTargetProbe({
    url: "https://classical.example",
    group: DEFAULT_GROUP,
    autoResult: {
      ok: true,
      tlsVersion: "TLSv1.3",
      cipher: "TLS_AES_128_GCM_SHA256",
      ephemeralKeyInfo: { type: "ECDH", name: "X25519", size: 253 },
      issuerCN: "R10",
      authorized: true,
      handshakeMs: 14.1,
    },
    strictPqcResult: {
      ok: false,
      errorStage: "tls",
      errorCode: "ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE",
      errorMessage: "ssl/tls alert handshake failure",
      authorized: false,
    },
    classicalResult: {
      ok: true,
      tlsVersion: "TLSv1.3",
      cipher: "TLS_AES_128_GCM_SHA256",
      ephemeralKeyInfo: { type: "ECDH", name: "X25519", size: 253 },
      issuerCN: "R10",
      authorized: true,
    },
  });

  assert.equal(result.status, "skip");
  assert.equal(result.skipReason, "server_classical_only");
  assert.equal(result.pqcHybrid, false);
  assert.equal(result.keyExchangeGroup, "X25519");
});

test("classifyTargetProbe skips on proxy_unreachable, network_unreachable, and mitm_proxy_detected", () => {
  const proxySkip = classifyTargetProbe({
    url: DEFAULT_TARGET_URL,
    group: DEFAULT_GROUP,
    proxyConfigured: true,
    autoResult: {
      ok: false,
      errorStage: "proxy",
      errorCode: "ERR_PROXY_CONNECT_FAILED",
      errorMessage: "Proxy CONNECT returned HTTP 403",
      viaProxy: true,
    },
  });
  assert.equal(proxySkip.status, "skip");
  assert.equal(proxySkip.skipReason, "proxy_unreachable");
  assert.equal(proxySkip.pqcHybrid, false);

  const networkSkip = classifyTargetProbe({
    url: DEFAULT_TARGET_URL,
    group: DEFAULT_GROUP,
    autoResult: {
      ok: false,
      errorStage: "network",
      errorCode: "ENOTFOUND",
      errorMessage: "getaddrinfo ENOTFOUND",
    },
  });
  assert.equal(networkSkip.status, "skip");
  assert.equal(networkSkip.skipReason, "network_unreachable");
  assert.equal(networkSkip.pqcHybrid, false);

  const mitmSkip = classifyTargetProbe({
    url: DEFAULT_TARGET_URL,
    group: DEFAULT_GROUP,
    proxyConfigured: true,
    autoResult: {
      ok: false,
      errorStage: "cert",
      errorCode: "SELF_SIGNED_CERT_IN_CHAIN",
      issuerCN: "Corp-MITM-CA",
      authorized: false,
      viaProxy: true,
    },
  });
  assert.equal(mitmSkip.status, "skip");
  assert.equal(mitmSkip.skipReason, "mitm_proxy_detected");
  assert.equal(mitmSkip.pqcHybrid, false);
  assert.equal(mitmSkip.authorized, false);
});

test("classifyTargetProbe fails on local OpenSSL curve rejection and direct invalid cert", () => {
  const curveFail = classifyTargetProbe({
    url: DEFAULT_TARGET_URL,
    group: DEFAULT_GROUP,
    autoResult: {
      ok: true,
      tlsVersion: "TLSv1.3",
      cipher: "TLS_AES_256_GCM_SHA384",
      ephemeralKeyInfo: { type: "ECDH", name: "X25519", size: 253 },
      authorized: true,
    },
    strictPqcResult: {
      ok: false,
      errorStage: "curve",
      errorCode: "ERR_CRYPTO_OPERATION_FAILED",
      errorMessage: "Failed to set ECDH curve",
    },
  });
  assert.equal(curveFail.status, "fail");
  assert.equal(curveFail.failReason, "unsupported_pqc_group");
  assert.equal(curveFail.pqcHybrid, false);

  const directCertFail = classifyTargetProbe({
    url: "https://self-signed.example",
    group: DEFAULT_GROUP,
    proxyConfigured: false,
    autoResult: {
      ok: false,
      errorStage: "cert",
      errorCode: "DEPTH_ZERO_SELF_SIGNED_CERT",
      issuerCN: "untrusted.local",
      authorized: false,
      viaProxy: false,
    },
  });
  assert.equal(directCertFail.status, "fail");
  assert.equal(directCertFail.failReason, "cert_verification_failed");
  assert.equal(directCertFail.pqcHybrid, false);
});

test("sanitizeProxyUrl strips credentials, query string, and hash fragment", () => {
  assert.equal(
    sanitizeProxyUrl(
      "http://alice:s3cr3tPass@proxy.internal:7890/connect?token=abc#frag",
    ),
    "http://proxy.internal:7890/connect",
  );
  assert.equal(
    sanitizeProxyUrl("http://user:pass@127.0.0.1:7890/?auth=1#section"),
    "http://127.0.0.1:7890",
  );
  assert.equal(sanitizeProxyUrl("  "), null);
  assert.equal(sanitizeProxyUrl(null), null);
});

test("parseProbeArgs handles multi --target, --direct overriding env proxy, and rejects invalid --timeout-ms", () => {
  const parsed = parseProbeArgs(
    [
      "--target",
      "https://one.example",
      "--target=https://two.example/path",
      "--direct",
      "--timeout-ms",
      "2500",
      "--group",
      "X25519MLKEM768",
      "--trace",
    ],
    {
      CAIRN_PROBE_PROXY: "http://secret:pw@127.0.0.1:7890",
      HTTPS_PROXY: "http://127.0.0.1:8080",
    },
  );

  assert.deepEqual(parsed.targets, [
    "https://one.example/",
    "https://two.example/path",
  ]);
  assert.equal(parsed.direct, true);
  assert.equal(parsed.proxy, null);
  assert.equal(parsed.timeoutMs, 2500);
  assert.equal(parsed.group, "X25519MLKEM768");
  assert.equal(parsed.trace, true);

  const envFallback = parseProbeArgs([], {
    HTTPS_PROXY: "http://user:pass@127.0.0.1:7890?k=v#h",
  });
  assert.deepEqual(envFallback.targets, [DEFAULT_TARGET_URL]);
  assert.equal(envFallback.proxy, "http://127.0.0.1:7890");
  assert.equal(envFallback.timeoutMs, DEFAULT_TIMEOUT_MS);

  for (const bad of ["0", "-10", "NaN", "Infinity", "abc", "9999999"]) {
    assert.throws(
      () => parseProbeArgs(["--timeout-ms", bad], {}),
      /Invalid --timeout-ms/,
    );
  }
  assert.throws(
    () => parseProbeArgs(["--target", "http://insecure.example"], {}),
    /https:/,
  );
});

test("detectRuntimeCapabilities reports Node, OpenSSL, defaultEcdhCurve, and boolean mlKemKeygenSupported", () => {
  const caps = detectRuntimeCapabilities();
  assert.equal(caps.node, process.versions.node);
  assert.equal(caps.openssl, process.versions.openssl);
  assert.equal(typeof caps.defaultEcdhCurve, "string");
  assert.equal(typeof caps.mlKemKeygenSupported, "boolean");
});

test("probeTarget runs strictPqc and skips classical when strictPqc passes", async () => {
  const curvesCalled = [];
  const res = await probeTarget("https://pqc.example", {
    group: "X25519MLKEM768",
    timeoutMs: 1000,
    probeTls: async ({ ecdhCurve }) => {
      curvesCalled.push(ecdhCurve);
      return {
        ok: true,
        tlsVersion: "TLSv1.3",
        cipher: "TLS_AES_256_GCM_SHA384",
        ephemeralKeyInfo: {},
        issuerCN: "WE1",
        authorized: true,
        handshakeMs: 5,
      };
    },
  });

  assert.deepEqual(curvesCalled, ["auto", "X25519MLKEM768"]);
  assert.equal(res.status, "pass");
  assert.equal(res.evidence, "strict-group-handshake");
});

test("probeTlsHandshake catches synchronous local invalid ecdhCurve rejection cleanly", async () => {
  const server = createNetServer((sock) => sock.destroy());
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();

  try {
    const res = await probeTlsHandshake({
      url: `https://127.0.0.1:${port}`,
      ecdhCurve: "INVALID_CURVE_NAME_FOR_TEST",
      timeoutMs: 500,
    });
    assert.equal(res.ok, false);
    assert.equal(res.errorStage, "curve");
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("local loopback mock HTTP CONNECT proxy returning 403 skips cleanly without hanging sockets or leaking creds", async () => {
  const proxyServer = createServer((_req, res) => {
    res.writeHead(403);
    res.end("Forbidden");
  });
  proxyServer.on("connect", (_req, clientSocket) => {
    clientSocket.write("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    clientSocket.destroy();
  });

  await new Promise((r) => proxyServer.listen(0, "127.0.0.1", r));
  const { port } = proxyServer.address();
  const tempDir = await mkdtemp(join(tmpdir(), "cairn-pqc-probe-"));
  const outPath = join(tempDir, "nested", "pqc-report.json");
  const secretProxy = `http://alice:topsecretpass@127.0.0.1:${port}/proxy?secret=1#frag`;

  try {
    const cli = await runCliSubprocess(
      [
        "--target",
        "https://pq.example.invalid",
        "--proxy",
        secretProxy,
        "--timeout-ms",
        "1000",
        "--out",
        outPath,
      ],
      { HTTP_PROXY: "", HTTPS_PROXY: "" },
    );

    assert.equal(cli.code, 0, cli.stderr);
    const written = await readFile(outPath, "utf8");
    assert.equal(cli.stdout, written);

    assert.equal(written.includes("/home/"), false);
    assert.equal(written.includes("alice"), false);
    assert.equal(written.includes("topsecretpass"), false);
    assert.equal(written.includes("secret=1"), false);
    assert.equal(written.includes("#frag"), false);
    assert.equal(written.includes("pqc-report.json"), false);

    const parsed = JSON.parse(written);
    assert.equal(parsed.schemaVersion, 1);
    assert.equal(parsed.proxy.configured, true);
    assert.equal(parsed.proxy.url, `http://127.0.0.1:${port}/proxy`);
    assert.equal(parsed.proxy.mode, "http-connect-tunnel");
    assert.equal(parsed.proxy.mitmDetected, false);
    assert.deepEqual(parsed.summary, { total: 1, pass: 0, skip: 1, fail: 0 });
    assert.equal(parsed.targets[0].status, "skip");
    assert.equal(parsed.targets[0].skipReason, "proxy_unreachable");
  } finally {
    await new Promise((r) => proxyServer.close(r));
    await rm(tempDir, { recursive: true, force: true });
  }
});

test("runPqcProbe returns schema v1 summary with zero host paths and CLI exits 1 on fail", async () => {
  const report = await runPqcProbe({
    targets: ["https://pqc.example", "https://classical.example"],
    proxy: "http://user:pw@127.0.0.1:7890?q=1#h",
    timeoutMs: 500,
    probeTls: async ({ url, ecdhCurve }) => {
      if (url.includes("pqc.example")) {
        return {
          ok: true,
          tlsVersion: "TLSv1.3",
          cipher: "TLS_AES_256_GCM_SHA384",
          ephemeralKeyInfo: {},
          issuerCN: "WE1",
          authorized: true,
          handshakeMs: 4.5,
        };
      }
      if (ecdhCurve === "X25519MLKEM768") {
        return {
          ok: false,
          errorStage: "tls",
          errorCode: "ERR_SSL_SSL/TLS_ALERT_HANDSHAKE_FAILURE",
          errorMessage: "handshake failure",
        };
      }
      return {
        ok: true,
        tlsVersion: "TLSv1.3",
        cipher: "TLS_AES_128_GCM_SHA256",
        ephemeralKeyInfo: { type: "ECDH", name: "X25519", size: 253 },
        issuerCN: "R10",
        authorized: true,
        handshakeMs: 6.1,
      };
    },
  });

  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes("/home/"), false);
  assert.equal(serialized.includes("user:pw"), false);
  assert.equal(report.schemaVersion, 1);
  assert.equal(report.proxy.url, "http://127.0.0.1:7890");
  assert.equal(report.proxy.mode, "http-connect-tunnel");
  assert.deepEqual(report.summary, { total: 2, pass: 1, skip: 1, fail: 0 });

  const helpCli = await runCliSubprocess(["--help"]);
  assert.equal(helpCli.code, 0);
  assert.match(
    helpCli.stdout,
    /Usage: node scripts\/bench\/pqc-tls-probe\.mjs/,
  );

  const badCli = await runCliSubprocess(["--timeout-ms", "0"]);
  assert.equal(badCli.code, 1);

  const dummyServer = createNetServer((sock) => sock.destroy());
  await new Promise((r) => dummyServer.listen(0, "127.0.0.1", r));
  const { port: dummyPort } = dummyServer.address();
  try {
    const failCli = await runCliSubprocess([
      "--target",
      `https://127.0.0.1:${dummyPort}`,
      "--group",
      "INVALID_CURVE_FOR_CLI_TEST",
      "--direct",
      "--timeout-ms",
      "500",
    ]);
    assert.equal(failCli.code, 1);
    const parsedFail = JSON.parse(failCli.stdout);
    assert.equal(parsedFail.summary.fail, 1);
    assert.equal(parsedFail.targets[0].status, "fail");
    assert.equal(parsedFail.targets[0].failReason, "unsupported_pqc_group");
  } finally {
    await new Promise((r) => dummyServer.close(r));
  }
});
