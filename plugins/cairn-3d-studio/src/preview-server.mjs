// Sandboxed loopback-only HTTP + SSE preview server for @cairn/3d-studio.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { exportGlb } from "./exporters.mjs";
import { StudioScene } from "./scene.mjs";

const VIEWER_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "viewer",
);

export const STRICT_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; object-src 'none'";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function assertLoopbackHost(host) {
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `Preview server only permits loopback host bindings (received '${host}')`,
    );
  }
}

function resolveOptionalThreeDir(threeDirOption) {
  const raw = threeDirOption ?? process.env.CAIRN_3D_THREE_DIR;
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const real = fs.realpathSync(raw.trim());
    const st = fs.statSync(real);
    return st.isDirectory() ? real : null;
  } catch {
    return null;
  }
}

function resolveSafeVendorFile(realRoot, urlPath) {
  const rel = urlPath.replace(/^\/vendor\/+/, "");
  if (!rel || rel.includes("\0") || rel.includes("..")) return null;
  const candidate = path.resolve(realRoot, rel);
  if (candidate !== realRoot && !candidate.startsWith(realRoot + path.sep)) {
    return null;
  }
  try {
    const realTarget = fs.realpathSync(candidate);
    if (
      realTarget !== realRoot &&
      !realTarget.startsWith(realRoot + path.sep)
    ) {
      return null;
    }
    const st = fs.statSync(realTarget);
    return st.isFile() ? realTarget : null;
  } catch {
    return null;
  }
}

function etagMatches(headerValue, etag) {
  if (typeof headerValue !== "string" || !headerValue) return false;
  const trimmed = headerValue.trim();
  if (trimmed === "*") return true;
  const weak = `W/${etag}`;
  const parts = trimmed.split(",");
  for (let i = 0; i < parts.length; i++) {
    const tag = parts[i].trim();
    if (tag === etag || tag === weak) return true;
  }
  return false;
}

function sendNotModified(res, etag) {
  res.writeHead(304, {
    ETag: etag,
    "Cache-Control": "no-cache",
    "Content-Security-Policy": STRICT_CSP,
    "X-Content-Type-Options": "nosniff",
  });
  res.end();
}

function sendStatic(res, filePath, contentType) {
  const body = fs.readFileSync(filePath);
  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": body.byteLength,
    "Content-Security-Policy": STRICT_CSP,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function sendJson(res, statusCode, data) {
  const body = Buffer.from(JSON.stringify(data), "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.byteLength,
    "Content-Security-Policy": STRICT_CSP,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
  });
  res.end(body);
}

/**
 * Create and start a loopback-only preview HTTP/SSE server.
 * Tracks every socket and SSE stream so `close()` exits cleanly in <100ms.
 */
export async function createPreviewServer({
  scene = new StudioScene(),
  host = "127.0.0.1",
  port = 0,
  threeDir = undefined,
} = {}) {
  assertLoopbackHost(host);
  const resolvedThreeDir = resolveOptionalThreeDir(threeDir);

  const sockets = new Set();
  const sseClients = new Set();
  let closed = false;

  const unsubscribe = scene.onChange((event) => {
    const frame = `event: revision\ndata: ${JSON.stringify(event)}\n\n`;
    for (const res of sseClients) {
      if (!res.destroyed && !res.writableEnded) {
        try {
          res.write(frame);
        } catch {
          sseClients.delete(res);
        }
      }
    }
  });

  const server = http.createServer((req, res) => {
    if (closed) {
      res.destroy();
      return;
    }
    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      sendJson(res, 405, { error: "Method not allowed" });
      return;
    }

    let pathname = "/";
    try {
      pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      sendJson(res, 400, { error: "Malformed URL" });
      return;
    }

    if (pathname === "/" || pathname === "/index.html") {
      sendStatic(
        res,
        path.join(VIEWER_DIR, "studio.html"),
        "text/html; charset=utf-8",
      );
      return;
    }
    if (pathname === "/studio.css") {
      sendStatic(
        res,
        path.join(VIEWER_DIR, "studio.css"),
        "text/css; charset=utf-8",
      );
      return;
    }
    if (pathname === "/studio.js") {
      sendStatic(
        res,
        path.join(VIEWER_DIR, "studio.js"),
        "application/javascript; charset=utf-8",
      );
      return;
    }
    if (pathname === "/scene.json") {
      const etag = `"rev-${scene.revision}"`;
      if (etagMatches(req.headers["if-none-match"], etag)) {
        sendNotModified(res, etag);
        return;
      }
      const body = scene.getJsonBuffer(Boolean(resolvedThreeDir));
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": body.byteLength,
        ETag: etag,
        "Cache-Control": "no-cache",
        "Content-Security-Policy": STRICT_CSP,
        "X-Content-Type-Options": "nosniff",
      });
      res.end(method === "HEAD" ? undefined : body);
      return;
    }
    if (pathname === "/scene.glb") {
      if (scene.nodes.size === 0) {
        res.writeHead(204, {
          "Content-Security-Policy": STRICT_CSP,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": "no-cache",
        });
        res.end();
        return;
      }
      const etag = `"rev-${scene.revision}"`;
      if (etagMatches(req.headers["if-none-match"], etag)) {
        sendNotModified(res, etag);
        return;
      }
      const glb = exportGlb(scene);
      res.writeHead(200, {
        "Content-Type": "model/gltf-binary",
        "Content-Length": glb.byteLength,
        ETag: etag,
        "Cache-Control": "no-cache",
        "Content-Security-Policy": STRICT_CSP,
        "X-Content-Type-Options": "nosniff",
      });
      res.end(method === "HEAD" ? undefined : glb);
      return;
    }
    if (pathname === "/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "Content-Security-Policy": STRICT_CSP,
        "X-Content-Type-Options": "nosniff",
      });
      res.write(
        `event: revision\ndata: ${JSON.stringify({ revision: scene.revision, reason: "connect" })}\n\n`,
      );
      sseClients.add(res);
      const cleanup = () => sseClients.delete(res);
      req.on("close", cleanup);
      res.on("close", cleanup);
      res.on("error", cleanup);
      return;
    }
    if (pathname.startsWith("/vendor/")) {
      if (!resolvedThreeDir) {
        sendJson(res, 404, { error: "Local vendor directory not configured" });
        return;
      }
      const target = resolveSafeVendorFile(resolvedThreeDir, pathname);
      if (!target) {
        sendJson(res, 404, { error: "Vendor module not found" });
        return;
      }
      const ext = path.extname(target).toLowerCase();
      const mime =
        ext === ".js" || ext === ".mjs"
          ? "application/javascript; charset=utf-8"
          : ext === ".json"
            ? "application/json; charset=utf-8"
            : "application/octet-stream";
      sendStatic(res, target, mime);
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const hostForUrl =
    host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const url = `http://${hostForUrl}:${actualPort}`;

  async function close() {
    if (closed) return;
    closed = true;
    unsubscribe();
    for (const res of sseClients) {
      try {
        res.end();
        res.destroy();
      } catch {
        // Ignore teardown errors on already-closed streams.
      }
    }
    sseClients.clear();

    for (const sock of sockets) {
      try {
        sock.destroy();
      } catch {
        // Ignore teardown errors on already-closed sockets.
      }
    }
    sockets.clear();

    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }

    await new Promise((resolve) => {
      server.close(() => resolve());
    });
  }

  return {
    url,
    host,
    port: actualPort,
    server,
    scene,
    threeAdapterAvailable: Boolean(resolvedThreeDir),
    close,
  };
}
