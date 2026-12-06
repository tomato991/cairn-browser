// Tier 0 zero-dependency post-quantum TLS 1.3 hybrid probe (`X25519MLKEM768`).
// Probes auto-negotiation, strict single-group handshake, and classical fallback
// to classify hybrid PQC support honestly across direct and HTTP CONNECT paths.

import { generateKeyPairSync } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { connect as netConnect, isIP } from "node:net";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { DEFAULT_ECDH_CURVE, connect as tlsConnect } from "node:tls";
import { fileURLToPath } from "node:url";

export const DEFAULT_TARGET_URL = "https://pq.cloudflareresearch.com";
export const DEFAULT_GROUP = "X25519MLKEM768";
export const DEFAULT_TIMEOUT_MS = 5000;
const MAX_TIMEOUT_MS = 300_000;

const MITM_CERT_ERROR_CODES = new Set([
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_GET_ISSUER_CERT",
  "SELF_SIGNED_CERT",
]);

const CERT_ERROR_CODES = new Set([
  ...MITM_CERT_ERROR_CODES,
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "HOSTNAME_MISMATCH",
  "ERR_TLS_CERT_SIGNATURE_ALGORITHM_UNSUPPORTED",
  "UNABLE_TO_VERIFY_FIRST_CERTIFICATE",
]);

const NETWORK_ERROR_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENETDOWN",
  "EHOSTDOWN",
  "EADDRNOTAVAIL",
  "ERR_SOCKET_TIMEOUT",
]);

function roundMs(value) {
  if (!Number.isFinite(value)) return null;
  return Math.round(value * 1000) / 1000;
}

function stripIpv6Brackets(hostname) {
  if (hostname.startsWith("[") && hostname.endsWith("]")) {
    return hostname.slice(1, -1);
  }
  return hostname;
}

function normalizeUrlInput(raw) {
  const parsed = new URL(String(raw).trim());
  if (parsed.protocol !== "https:") {
    throw new Error(`Target URL must use https: protocol (${raw})`);
  }
  return parsed.toString();
}

export function sanitizeProxyUrl(raw) {
  if (raw === null || raw === undefined) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)
    ? trimmed
    : `http://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    const formatted = parsed.toString();
    return parsed.pathname === "/" && formatted.endsWith("/")
      ? formatted.slice(0, -1)
      : formatted;
  } catch {
    return null;
  }
}

function resolveEnvProxy(env) {
  if (!env || typeof env !== "object") return null;
  const raw =
    [env.CAIRN_PROBE_PROXY, env.HTTPS_PROXY, env.https_proxy]
      .map((val) => (typeof val === "string" ? val.trim() : ""))
      .find(Boolean) ?? null;
  if (!raw) return null;
  return sanitizeProxyUrl(raw);
}

export function parseProbeArgs(argv, env = process.env) {
  const targets = [];
  let proxy = null;
  let proxySet = false;
  let direct = false;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let group = DEFAULT_GROUP;
  let trace = false;
  let out = null;
  let help = false;

  const takeValue = (flag, index) => {
    const arg = argv[index];
    const eqIndex = arg.indexOf("=");
    if (eqIndex !== -1) {
      return { value: arg.slice(eqIndex + 1), nextIndex: index };
    }
    if (index + 1 >= argv.length) {
      throw new Error(`Missing value for ${flag}`);
    }
    return { value: argv[index + 1], nextIndex: index + 1 };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--direct") {
      direct = true;
      proxy = null;
      proxySet = false;
    } else if (arg === "--trace") {
      trace = true;
    } else if (arg === "--target" || arg.startsWith("--target=")) {
      const { value, nextIndex } = takeValue("--target", i);
      i = nextIndex;
      targets.push(normalizeUrlInput(value));
    } else if (arg === "--proxy" || arg.startsWith("--proxy=")) {
      const { value, nextIndex } = takeValue("--proxy", i);
      i = nextIndex;
      const sanitized = sanitizeProxyUrl(value);
      if (!sanitized) {
        throw new Error(`Invalid proxy URL: ${value}`);
      }
      proxy = value.trim();
      proxySet = true;
      direct = false;
    } else if (arg === "--timeout-ms" || arg.startsWith("--timeout-ms=")) {
      const { value, nextIndex } = takeValue("--timeout-ms", i);
      i = nextIndex;
      const parsed = Number(value);
      if (
        !String(value).trim() ||
        !Number.isFinite(parsed) ||
        parsed <= 0 ||
        parsed > MAX_TIMEOUT_MS
      ) {
        throw new Error(
          `Invalid --timeout-ms (${value}): expected finite number in (0, ${MAX_TIMEOUT_MS}]`,
        );
      }
      timeoutMs = Math.round(parsed);
    } else if (arg === "--group" || arg.startsWith("--group=")) {
      const { value, nextIndex } = takeValue("--group", i);
      i = nextIndex;
      const trimmed = String(value).trim();
      if (!trimmed) {
        throw new Error("Invalid --group: must be a non-empty string");
      }
      group = trimmed;
    } else if (arg === "--out" || arg.startsWith("--out=")) {
      const { value, nextIndex } = takeValue("--out", i);
      i = nextIndex;
      const trimmed = String(value).trim();
      if (!trimmed) {
        throw new Error("Invalid --out: must be a non-empty path");
      }
      out = resolve(trimmed);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (!direct && !proxySet) {
    proxy = resolveEnvProxy(env);
  }

  return {
    targets: targets.length > 0 ? targets : [DEFAULT_TARGET_URL],
    proxy,
    direct,
    timeoutMs,
    group,
    trace,
    out,
    help,
  };
}

export function printUsage() {
  process.stdout.write(
    [
      "Usage: node scripts/bench/pqc-tls-probe.mjs [options]",
      "",
      "Options:",
      `  --target <url>       Target HTTPS URL (repeatable, default: ${DEFAULT_TARGET_URL})`,
      "  --proxy <url>        HTTP CONNECT proxy URL (overrides CAIRN_PROBE_PROXY / HTTPS_PROXY)",
      "  --direct             Bypass environment proxy and probe directly",
      `  --timeout-ms <n>     Per-handshake timeout in ms (default: ${DEFAULT_TIMEOUT_MS})`,
      `  --group <name>       PQC hybrid key exchange group (default: ${DEFAULT_GROUP})`,
      "  --trace              Read /cdn-cgi/trace kex= corroboration when available",
      "  --out <path>         Write pretty JSON report to <path>",
      "  -h, --help           Show this help message",
      "",
    ].join("\n"),
  );
}

export function detectRuntimeCapabilities() {
  let mlKemKeygenSupported = false;
  try {
    generateKeyPairSync("ml-kem-768");
    mlKemKeygenSupported = true;
  } catch {
    mlKemKeygenSupported = false;
  }

  return {
    node: process.versions.node,
    openssl: process.versions.openssl ?? null,
    defaultEcdhCurve: DEFAULT_ECDH_CURVE ?? null,
    mlKemKeygenSupported,
  };
}

function isLocalCurveError(result) {
  if (!result || result.ok) return false;
  if (result.errorStage === "curve") return true;
  const code = String(result.errorCode ?? "");
  const msg = String(result.errorMessage ?? "");
  if (code === "ERR_TLS_INVALID_CURVE") return true;
  if (code === "ERR_CRYPTO_OPERATION_FAILED") {
    return (
      /ecdh curve|invalid curve|unknown curve|unsupported curve/i.test(msg) ||
      msg.length === 0
    );
  }
  return /failed to set ecdh curve|invalid ecdh curve|unknown curve/i.test(msg);
}

function isProxyError(result) {
  if (!result || result.ok) return false;
  if (result.errorStage === "proxy") return true;
  const code = String(result.errorCode ?? "");
  return (
    code === "ERR_PROXY_UNREACHABLE" ||
    code === "ERR_PROXY_CONNECT_FAILED" ||
    code === "ERR_PROXY_CONNECT_CLOSED"
  );
}

function extractCertCode(result) {
  const code = String(result?.errorCode ?? "").trim();
  if (code) return code;
  const authErr = String(result?.authorizationError ?? "").trim();
  if (authErr) return authErr;
  return "";
}

function isMitmCertError(result, viaProxy) {
  if (!viaProxy || !result || result.ok) return false;
  const code = extractCertCode(result);
  if (MITM_CERT_ERROR_CODES.has(code)) return true;
  const msg = String(result.errorMessage ?? "");
  return /self[- ]signed certificate|unable to verify the first certificate|unable to get local issuer certificate/i.test(
    msg,
  );
}

function isCertError(result) {
  if (!result) return false;
  if (result.ok && result.authorized !== false) return false;
  if (result.errorStage === "cert") return true;
  const code = extractCertCode(result);
  if (CERT_ERROR_CODES.has(code)) return true;
  if (result.authorized === false && !result.errorCode) return true;
  const msg = String(result.errorMessage ?? "");
  return /certificate|self[- ]signed|unable to verify|altname|hostname/i.test(
    msg,
  );
}

function isNetworkError(result) {
  if (!result || result.ok) return false;
  if (result.errorStage === "network") return true;
  const code = String(result.errorCode ?? "");
  if (NETWORK_ERROR_CODES.has(code)) return true;
  return result.errorStage !== "tls" && result.timedOut === true;
}

function hasMlkemName(value) {
  return typeof value === "string" && /mlkem/i.test(value);
}

export function classifyTargetProbe({
  url,
  group = DEFAULT_GROUP,
  autoResult = null,
  strictPqcResult = null,
  classicalResult = null,
  proxyConfigured = false,
  traceKex: explicitTraceKex = undefined,
}) {
  const viaProxy = Boolean(
    proxyConfigured ||
    autoResult?.viaProxy ||
    strictPqcResult?.viaProxy ||
    classicalResult?.viaProxy,
  );

  const primaryOk = autoResult?.ok
    ? autoResult
    : classicalResult?.ok
      ? classicalResult
      : null;
  const tlsVersion =
    autoResult?.tlsVersion ??
    strictPqcResult?.tlsVersion ??
    classicalResult?.tlsVersion ??
    null;
  const cipher =
    autoResult?.cipher ??
    strictPqcResult?.cipher ??
    classicalResult?.cipher ??
    null;
  const ephemeralKeyInfo =
    autoResult?.ephemeralKeyInfo ??
    strictPqcResult?.ephemeralKeyInfo ??
    classicalResult?.ephemeralKeyInfo ??
    null;
  const issuerCN =
    autoResult?.issuerCN ??
    strictPqcResult?.issuerCN ??
    classicalResult?.issuerCN ??
    null;
  const authorized =
    autoResult?.authorized !== undefined
      ? autoResult.authorized
      : strictPqcResult?.authorized !== undefined
        ? strictPqcResult.authorized
        : classicalResult?.authorized !== undefined
          ? classicalResult.authorized
          : null;
  const traceKex =
    explicitTraceKex ??
    autoResult?.traceKex ??
    strictPqcResult?.traceKex ??
    null;
  const handshakeMs =
    autoResult?.handshakeMs ??
    strictPqcResult?.handshakeMs ??
    classicalResult?.handshakeMs ??
    null;

  const base = {
    url,
    tlsVersion,
    cipher,
    ephemeralKeyInfo,
    keyExchangeGroup: null,
    pqcHybrid: false,
    issuerCN,
    authorized,
    ...(traceKex !== null && traceKex !== undefined ? { traceKex } : {}),
    handshakeMs,
  };

  if (isLocalCurveError(strictPqcResult) || isLocalCurveError(autoResult)) {
    return {
      ...base,
      status: "fail",
      failReason: "unsupported_pqc_group",
    };
  }

  if (isProxyError(autoResult) || isProxyError(strictPqcResult)) {
    return {
      ...base,
      status: "skip",
      skipReason: "proxy_unreachable",
    };
  }

  if (
    isMitmCertError(autoResult, viaProxy) ||
    isMitmCertError(strictPqcResult, viaProxy)
  ) {
    return {
      ...base,
      authorized: false,
      status: "skip",
      skipReason: "mitm_proxy_detected",
    };
  }

  if (
    isCertError(autoResult) ||
    isCertError(strictPqcResult) ||
    isCertError(classicalResult)
  ) {
    return {
      ...base,
      authorized: false,
      status: "fail",
      failReason: "cert_verification_failed",
    };
  }

  if (isNetworkError(autoResult) && !classicalResult?.ok) {
    return {
      ...base,
      status: "skip",
      skipReason: "network_unreachable",
    };
  }

  if (
    tlsVersion === "TLSv1.3" &&
    authorized !== false &&
    autoResult?.ok !== false
  ) {
    if (hasMlkemName(ephemeralKeyInfo?.name)) {
      return {
        ...base,
        status: "pass",
        evidence: "ephemeral-key-info",
        keyExchangeGroup: ephemeralKeyInfo.name,
        pqcHybrid: true,
      };
    }

    if (
      strictPqcResult?.ok === true &&
      (strictPqcResult.tlsVersion ?? tlsVersion) === "TLSv1.3" &&
      strictPqcResult.authorized !== false
    ) {
      const kexGroup =
        (hasMlkemName(strictPqcResult.ephemeralKeyInfo?.name)
          ? strictPqcResult.ephemeralKeyInfo.name
          : null) ??
        (hasMlkemName(traceKex) ? traceKex : null) ??
        group;
      return {
        ...base,
        status: "pass",
        evidence: "strict-group-handshake",
        keyExchangeGroup: kexGroup,
        pqcHybrid: true,
      };
    }

    if (hasMlkemName(traceKex)) {
      return {
        ...base,
        status: "pass",
        evidence: "trace-kex",
        keyExchangeGroup: traceKex,
        pqcHybrid: true,
      };
    }
  }

  if (strictPqcResult && !strictPqcResult.ok && primaryOk) {
    const fallbackGroup =
      primaryOk.ephemeralKeyInfo?.name ??
      (hasMlkemName(traceKex) ? null : traceKex) ??
      null;
    return {
      ...base,
      tlsVersion: primaryOk.tlsVersion ?? base.tlsVersion,
      cipher: primaryOk.cipher ?? base.cipher,
      ephemeralKeyInfo: primaryOk.ephemeralKeyInfo ?? base.ephemeralKeyInfo,
      issuerCN: primaryOk.issuerCN ?? base.issuerCN,
      authorized: primaryOk.authorized ?? base.authorized,
      keyExchangeGroup: fallbackGroup,
      status: "skip",
      skipReason: "server_classical_only",
    };
  }

  if (isNetworkError(strictPqcResult) && !primaryOk) {
    return {
      ...base,
      status: "skip",
      skipReason: "network_unreachable",
    };
  }

  return {
    ...base,
    status: "fail",
    failReason: "tls_handshake_failed",
  };
}

function openHttpConnectTunnel({
  proxyUrl,
  targetHost,
  targetPort,
  timeoutMs,
}) {
  return new Promise((resolveTunnel, rejectTunnel) => {
    let parsedProxy;
    try {
      const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(proxyUrl)
        ? proxyUrl
        : `http://${proxyUrl}`;
      parsedProxy = new URL(candidate);
    } catch (err) {
      rejectTunnel({
        errorStage: "proxy",
        errorCode: "ERR_PROXY_UNREACHABLE",
        errorMessage: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const proxyHost = stripIpv6Brackets(parsedProxy.hostname);
    const proxyPort = parsedProxy.port
      ? Number(parsedProxy.port)
      : parsedProxy.protocol === "https:"
        ? 443
        : 80;
    const authority = targetHost.includes(":")
      ? `[${targetHost}]:${targetPort}`
      : `${targetHost}:${targetPort}`;

    let settled = false;
    let socket = null;
    let responseHead = "";

    const cleanupListeners = () => {
      if (!socket) return;
      socket.removeAllListeners("data");
      socket.removeAllListeners("error");
      socket.removeAllListeners("close");
      socket.removeAllListeners("end");
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      socket?.destroy();
      rejectTunnel({
        errorStage: "proxy",
        errorCode: "ETIMEDOUT",
        errorMessage: "Proxy CONNECT timed out",
        timedOut: true,
      });
    }, timeoutMs);
    timer.unref?.();

    const fail = (info) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupListeners();
      socket?.destroy();
      rejectTunnel({ errorStage: "proxy", ...info });
    };

    const connectOpts = { host: proxyHost, port: proxyPort };
    socket =
      parsedProxy.protocol === "https:"
        ? tlsConnect({
            ...connectOpts,
            servername: isIP(proxyHost) ? undefined : proxyHost,
          })
        : netConnect(connectOpts);

    const authHeader =
      parsedProxy.username || parsedProxy.password
        ? `Proxy-Authorization: Basic ${Buffer.from(
            `${decodeURIComponent(parsedProxy.username)}:${decodeURIComponent(parsedProxy.password)}`,
          ).toString("base64")}\r\n`
        : "";

    const connectEvent =
      parsedProxy.protocol === "https:" ? "secureConnect" : "connect";
    socket.once(connectEvent, () => {
      if (settled) return;
      socket.write(
        `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${authHeader}\r\n`,
      );
    });

    socket.on("data", (chunk) => {
      if (settled) return;
      responseHead += chunk.toString("latin1");
      const headerEnd = responseHead.indexOf("\r\n\r\n");
      if (headerEnd === -1) {
        if (responseHead.length > 16384) {
          fail({
            errorCode: "ERR_PROXY_CONNECT_FAILED",
            errorMessage: "Proxy CONNECT response header too large",
          });
        }
        return;
      }

      const statusLine = responseHead.slice(0, responseHead.indexOf("\r\n"));
      const match = /^HTTP\/\d+\.\d+\s+(\d{3})/.exec(statusLine);
      const statusCode = match ? Number(match[1]) : 0;
      const remainder = responseHead.slice(headerEnd + 4);

      if (statusCode !== 200) {
        fail({
          errorCode: "ERR_PROXY_CONNECT_FAILED",
          errorMessage: `Proxy CONNECT returned HTTP ${statusCode || "invalid"}`,
        });
        return;
      }

      settled = true;
      clearTimeout(timer);
      cleanupListeners();
      if (remainder.length > 0) {
        socket.unshift(Buffer.from(remainder, "latin1"));
      }
      resolveTunnel(socket);
    });

    socket.once("error", (err) => {
      fail({
        errorCode: err?.code ?? "ERR_PROXY_UNREACHABLE",
        errorMessage: err?.message ?? String(err),
      });
    });

    socket.once("close", () => {
      fail({
        errorCode: "ERR_PROXY_CONNECT_CLOSED",
        errorMessage: "Proxy closed connection before CONNECT completed",
      });
    });
  });
}

function readTraceKex(tlsSocket, hostHeader, timeoutMs) {
  return new Promise((resolveTrace) => {
    let settled = false;
    let body = "";

    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      tlsSocket.removeListener("data", onData);
      tlsSocket.removeListener("end", onEnd);
      tlsSocket.removeListener("error", onErr);
      tlsSocket.removeListener("close", onEnd);
      resolveTrace(value);
    };

    const parseTrace = () => {
      const sep = body.indexOf("\r\n\r\n");
      if (sep === -1) return null;
      const statusLine = body.slice(0, body.indexOf("\r\n"));
      if (!/^HTTP\/\d+\.\d+\s+200\b/.test(statusLine)) return null;
      const payload = body.slice(sep + 4);
      const match = /^kex=([^\r\n]+)$/m.exec(payload);
      return match ? match[1].trim() : null;
    };

    const onData = (chunk) => {
      body += chunk.toString("utf8");
      if (body.length > 65536) {
        done(parseTrace());
      }
    };
    const onEnd = () => done(parseTrace());
    const onErr = () => done(null);

    const timer = setTimeout(
      () => done(parseTrace()),
      Math.max(100, timeoutMs),
    );
    timer.unref?.();

    tlsSocket.on("data", onData);
    tlsSocket.once("end", onEnd);
    tlsSocket.once("close", onEnd);
    tlsSocket.once("error", onErr);
    tlsSocket.write(
      `GET /cdn-cgi/trace HTTP/1.1\r\nHost: ${hostHeader}\r\nUser-Agent: cairn-pqc-probe\r\nConnection: close\r\n\r\n`,
    );
  });
}

function extractIssuerCn(cert) {
  if (!cert || typeof cert !== "object") return null;
  const cn = cert.issuer?.CN;
  if (Array.isArray(cn)) return cn[0] ? String(cn[0]) : null;
  return typeof cn === "string" && cn.length > 0 ? cn : null;
}

export async function probeTlsHandshake({
  url,
  ecdhCurve,
  proxy = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  readTrace = false,
  rejectUnauthorized = true,
}) {
  const target = new URL(url);
  const host = stripIpv6Brackets(target.hostname);
  const port = target.port ? Number(target.port) : 443;
  const servername = isIP(host) ? undefined : host;
  const viaProxy = Boolean(proxy);
  const startMs = performance.now();

  let tunnelSocket = null;
  if (proxy) {
    try {
      tunnelSocket = await openHttpConnectTunnel({
        proxyUrl: proxy,
        targetHost: host,
        targetPort: port,
        timeoutMs,
      });
    } catch (proxyErr) {
      return {
        ok: false,
        errorStage: "proxy",
        errorCode: proxyErr?.errorCode ?? "ERR_PROXY_UNREACHABLE",
        errorMessage: proxyErr?.errorMessage ?? String(proxyErr),
        timedOut: Boolean(proxyErr?.timedOut),
        viaProxy: true,
        handshakeMs: roundMs(performance.now() - startMs),
      };
    }
  }

  return new Promise((resolveHandshake) => {
    let settled = false;
    let handshakeCompleted = false;
    let tcpConnected = Boolean(tunnelSocket);
    let tlsSocket = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      tlsSocket?.destroy();
      tunnelSocket?.destroy();
      resolveHandshake({
        ...result,
        viaProxy,
        handshakeMs: result.handshakeMs ?? roundMs(performance.now() - startMs),
      });
    };

    const elapsedSoFar = performance.now() - startMs;
    const remainingMs = Math.max(50, timeoutMs - elapsedSoFar);
    const timer = setTimeout(() => {
      finish({
        ok: false,
        timedOut: true,
        errorStage: tcpConnected ? "tls" : "network",
        errorCode: "ETIMEDOUT",
        errorMessage: "TLS probe timed out",
      });
    }, remainingMs);
    timer.unref?.();

    const tlsOpts = {
      ...(tunnelSocket ? { socket: tunnelSocket } : { host, port }),
      ...(servername ? { servername } : {}),
      ecdhCurve,
      rejectUnauthorized,
    };

    try {
      tlsSocket = tlsConnect(tlsOpts);
    } catch (syncErr) {
      const code = syncErr?.code ?? "ERR_CRYPTO_OPERATION_FAILED";
      const msg = syncErr?.message ?? String(syncErr);
      finish({
        ok: false,
        errorStage: isLocalCurveError({ errorCode: code, errorMessage: msg })
          ? "curve"
          : "tls",
        errorCode: code,
        errorMessage: msg,
      });
      return;
    }

    tlsSocket.once("connect", () => {
      tcpConnected = true;
    });

    tlsSocket.once("secureConnect", async () => {
      handshakeCompleted = true;
      const handshakeMs = roundMs(performance.now() - startMs);
      const tlsVersion = tlsSocket.getProtocol() ?? null;
      const cipher = tlsSocket.getCipher()?.name ?? null;
      const ephemeralKeyInfo = tlsSocket.getEphemeralKeyInfo() ?? null;
      let peerCert = null;
      try {
        peerCert = tlsSocket.getPeerCertificate();
      } catch {
        peerCert = null;
      }
      const issuerCN = extractIssuerCn(peerCert);
      const authorized = Boolean(tlsSocket.authorized);
      const authorizationError = tlsSocket.authorizationError
        ? String(tlsSocket.authorizationError)
        : null;

      let traceKex = null;
      if (readTrace && authorized) {
        const leftMs = Math.max(100, timeoutMs - (performance.now() - startMs));
        traceKex = await readTraceKex(tlsSocket, target.host, leftMs);
      }

      finish({
        ok: true,
        tlsVersion,
        cipher,
        ephemeralKeyInfo,
        issuerCN,
        authorized,
        authorizationError,
        traceKex,
        handshakeMs,
      });
    });

    tlsSocket.once("error", (err) => {
      if (handshakeCompleted) return;
      let peerCert = null;
      try {
        peerCert = tlsSocket.getPeerCertificate();
      } catch {
        peerCert = null;
      }
      const issuerCN = extractIssuerCn(peerCert);
      const code = err?.code ?? null;
      const message = err?.message ?? String(err);
      const authorizationError = tlsSocket.authorizationError
        ? String(tlsSocket.authorizationError)
        : null;

      let errorStage = "tls";
      if (isLocalCurveError({ errorCode: code, errorMessage: message })) {
        errorStage = "curve";
      } else if (
        CERT_ERROR_CODES.has(String(code ?? "")) ||
        CERT_ERROR_CODES.has(String(authorizationError ?? ""))
      ) {
        errorStage = "cert";
      } else if (!tcpConnected && NETWORK_ERROR_CODES.has(String(code ?? ""))) {
        errorStage = "network";
      }

      finish({
        ok: false,
        errorStage,
        errorCode: code,
        errorMessage: message,
        authorizationError,
        issuerCN,
        authorized: false,
      });
    });
  });
}

export async function probeTarget(url, opts = {}) {
  const group = opts.group ?? DEFAULT_GROUP;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const proxy = opts.direct ? null : (opts.proxy ?? null);
  const readTrace = Boolean(opts.trace);
  const probeTls = opts.probeTls ?? probeTlsHandshake;

  const autoResult = await probeTls({
    url,
    ecdhCurve: "auto",
    proxy,
    timeoutMs,
    readTrace,
  });

  if (
    isProxyError(autoResult) ||
    isNetworkError(autoResult) ||
    isLocalCurveError(autoResult) ||
    isMitmCertError(autoResult, Boolean(proxy)) ||
    isCertError(autoResult)
  ) {
    return classifyTargetProbe({
      url,
      group,
      autoResult,
      proxyConfigured: Boolean(proxy),
    });
  }

  const strictPqcResult = await probeTls({
    url,
    ecdhCurve: group,
    proxy,
    timeoutMs,
    readTrace: false,
  });

  let classicalResult = null;
  if (
    !strictPqcResult?.ok &&
    !isLocalCurveError(strictPqcResult) &&
    !isProxyError(strictPqcResult) &&
    !isMitmCertError(strictPqcResult, Boolean(proxy)) &&
    !isCertError(strictPqcResult)
  ) {
    classicalResult = await probeTls({
      url,
      ecdhCurve: "X25519",
      proxy,
      timeoutMs,
      readTrace: false,
    });
  }

  return classifyTargetProbe({
    url,
    group,
    autoResult,
    strictPqcResult,
    classicalResult,
    proxyConfigured: Boolean(proxy),
  });
}

export async function runPqcProbe(opts = {}) {
  const targets =
    Array.isArray(opts.targets) && opts.targets.length > 0
      ? opts.targets
      : [DEFAULT_TARGET_URL];
  const group = opts.group ?? DEFAULT_GROUP;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const rawProxy = opts.direct ? null : (opts.proxy ?? null);
  const sanitizedProxy = sanitizeProxyUrl(rawProxy);
  const runtime = opts.capabilities ?? detectRuntimeCapabilities();
  const probeTargetFn = opts.probeTargetFn ?? probeTarget;

  const targetResults = [];
  for (const url of targets) {
    targetResults.push(
      await probeTargetFn(url, {
        group,
        timeoutMs,
        proxy: rawProxy,
        direct: Boolean(opts.direct),
        trace: Boolean(opts.trace),
        probeTls: opts.probeTls,
      }),
    );
  }

  let pass = 0;
  let skip = 0;
  let fail = 0;
  for (const entry of targetResults) {
    if (entry.status === "pass") pass += 1;
    else if (entry.status === "skip") skip += 1;
    else fail += 1;
  }

  return {
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    runtime,
    proxy: {
      configured: Boolean(sanitizedProxy),
      url: sanitizedProxy,
      mode: sanitizedProxy ? "http-connect-tunnel" : "direct",
      mitmDetected: targetResults.some(
        (entry) => entry.skipReason === "mitm_proxy_detected",
      ),
    },
    group,
    targets: targetResults,
    summary: {
      total: targetResults.length,
      pass,
      skip,
      fail,
    },
  };
}

const isMainModule =
  Boolean(process.argv[1]) &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMainModule) {
  let args;
  try {
    args = parseProbeArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(
      `${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  }

  if (args.help) {
    printUsage();
    process.exit(0);
  }

  const report = await runPqcProbe(args);
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (args.out) {
    await mkdir(dirname(args.out), { recursive: true });
    await writeFile(args.out, serialized, "utf8");
  }
  process.stdout.write(serialized);

  process.exitCode = report.summary.fail > 0 ? 1 : 0;
}
