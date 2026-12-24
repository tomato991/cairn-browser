import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
  MAX_IMPORT_BYTES,
  defaultImportedBookmarksPath,
  importBookmarksFile,
} from "../dist/src/import-profile.js";
import { hostDirectory } from "../dist/src/linux/client.js";
import { runMain } from "../dist/src/run.js";

function bufferWriter() {
  let text = "";
  return {
    write(chunk) {
      text += String(chunk);
    },
    get text() {
      return text;
    },
  };
}

test("dry-run writes zero bytes, digest gates --apply, repeat apply is idempotent, file mode is 0600", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-import-"));
  try {
    const src = join(dir, "Bookmarks");
    const target = join(dir, "state", "bookmarks.json");
    const doc = {
      roots: {
        bookmark_bar: {
          type: "folder",
          name: "Bar",
          children: [
            { type: "url", name: "Docs", url: "https://example.com/docs" },
            { type: "url", name: "Dup", url: "https://example.com/docs" },
            { type: "url", name: "BadJS", url: "javascript:alert(1)" },
            {
              type: "url",
              name: "Cred",
              url: "https://example.com/?token=secret",
            },
          ],
        },
      },
    };
    await writeFile(src, JSON.stringify(doc));

    const preview = await importBookmarksFile({
      bookmarksFile: src,
      targetPath: target,
    });
    assert.equal(preview.ok, true);
    assert.equal(preview.mode, "dry-run");
    assert.equal(preview.accepted, 1);
    assert.equal(preview.duplicates, 1);
    assert.equal(preview.rejected, 2);
    assert.equal(preview.bytesWritten, 0);
    await assert.rejects(() => stat(target));

    const badDigest = await importBookmarksFile({
      bookmarksFile: src,
      targetPath: target,
      apply: true,
      expectDigest: "deadbeef",
    });
    assert.deepEqual(badDigest, { ok: false, code: "IMPORT_DIGEST_MISMATCH" });

    // Changing allowQuery must invalidate the preview digest.
    const optionMismatch = await importBookmarksFile({
      bookmarksFile: src,
      targetPath: target,
      apply: true,
      allowQuery: true,
      expectDigest: preview.sourceDigest,
    });
    assert.deepEqual(optionMismatch, {
      ok: false,
      code: "IMPORT_DIGEST_MISMATCH",
    });

    const applied = await importBookmarksFile({
      bookmarksFile: src,
      targetPath: target,
      apply: true,
      expectDigest: preview.sourceDigest,
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.mode, "apply");
    assert.ok(applied.bytesWritten > 0);
    const st = await stat(target);
    assert.equal(st.mode & 0o777, 0o600);

    const repeat = await importBookmarksFile({
      bookmarksFile: src,
      targetPath: target,
      apply: true,
      expectDigest: preview.sourceDigest,
    });
    assert.equal(repeat.ok, true);
    assert.equal(repeat.accepted, 0);
    // Both the in-file duplicate and the already-imported URL count as duplicates.
    assert.equal(repeat.duplicates, 2);

    const saved = JSON.parse(await readFile(target, "utf8"));
    assert.equal(Array.isArray(saved), true);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].url, "https://example.com/docs");
    assert.equal(typeof saved[0].title, "string");
    assert.equal(typeof saved[0].createdAt, "number");
    assert.ok(saved[0].createdAt > 0);

    // Corrupt or non-array store must fail closed and never erase existing data.
    const corruptTarget = join(dir, "corrupt-bookmarks.json");
    await writeFile(corruptTarget, '{"not":"an-array"}');
    assert.deepEqual(
      await importBookmarksFile({
        bookmarksFile: src,
        targetPath: corruptTarget,
      }),
      { ok: false, code: "IMPORT_STORE_CORRUPT" },
    );
    assert.equal(await readFile(corruptTarget, "utf8"), '{"not":"an-array"}');

    // Oversized store (> 16 MiB) must abort instead of wiping saved bookmarks.
    const hugeTarget = join(dir, "huge-bookmarks.json");
    await writeFile(hugeTarget, Buffer.alloc(16 * 1024 * 1024 + 1, 0x20));
    assert.deepEqual(
      await importBookmarksFile({ bookmarksFile: src, targetPath: hugeTarget }),
      { ok: false, code: "IMPORT_STORE_TOO_LARGE" },
    );

    // Unrelated plain text must be rejected instead of producing an empty preview.
    const plain = join(dir, "links.txt");
    await writeFile(plain, "https://example.com\nhttps://example.org\n");
    assert.deepEqual(await importBookmarksFile({ bookmarksFile: plain }), {
      ok: false,
      code: "IMPORT_INVALID_NETSCAPE_HTML",
    });

    // Valid empty Netscape bookmark export is accepted with 0 bookmarks.
    const emptyHtml = join(dir, "empty.html");
    await writeFile(
      emptyHtml,
      "<!DOCTYPE NETSCAPE-Bookmark-file-1><DL><p></DL>",
    );
    const emptyPreview = await importBookmarksFile({
      bookmarksFile: emptyHtml,
      targetPath: join(dir, "empty-out.json"),
    });
    assert.equal(emptyPreview.ok, true);
    assert.equal(emptyPreview.accepted, 0);
    assert.equal(emptyPreview.bytesWritten, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rejects sensitive profile files, symlinks, directories, FIFOs, oversized files, and bad JSON", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-import-adv-"));
  try {
    for (const name of [
      "Cookies",
      "Cookies-journal",
      "Login Data",
      "Local State",
      "Web Data",
      "History",
      "Preferences",
      "Secure Preferences",
      "Network Persistent State",
      "Trust Tokens",
      "Visited Links",
    ]) {
      const p = join(dir, name);
      await writeFile(p, "{}");
      const res = await importBookmarksFile({ bookmarksFile: p });
      assert.deepEqual(res, {
        ok: false,
        code: "IMPORT_FORBIDDEN_SENSITIVE_FILE",
      });
    }

    const real = join(dir, "real.json");
    await writeFile(real, '{"roots":{}}');
    const link = join(dir, "link.json");
    await symlink(real, link);
    assert.deepEqual(await importBookmarksFile({ bookmarksFile: link }), {
      ok: false,
      code: "IMPORT_SYMLINK_FORBIDDEN",
    });

    const subdir = join(dir, "folder");
    await mkdir(subdir);
    assert.deepEqual(await importBookmarksFile({ bookmarksFile: subdir }), {
      ok: false,
      code: "IMPORT_NOT_REGULAR_FILE",
    });

    if (process.platform !== "win32") {
      const fifo = join(dir, "pipe.json");
      execFileSync("mkfifo", [fifo]);
      const fifoRes = await importBookmarksFile({ bookmarksFile: fifo });
      assert.deepEqual(fifoRes, { ok: false, code: "IMPORT_NOT_REGULAR_FILE" });
    }

    const big = join(dir, "big.json");
    await writeFile(big, Buffer.alloc(MAX_IMPORT_BYTES + 1, 0x20));
    assert.deepEqual(await importBookmarksFile({ bookmarksFile: big }), {
      ok: false,
      code: "IMPORT_FILE_TOO_LARGE",
    });

    const badJson = join(dir, "broken.json");
    await writeFile(badJson, "{not json");
    assert.deepEqual(await importBookmarksFile({ bookmarksFile: badJson }), {
      ok: false,
      code: "IMPORT_INVALID_JSON",
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("rejects >= 100 adversarial URLs in Netscape HTML including entities, fragments, and encoded creds", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-import-html-"));
  try {
    const badUrls = [
      "javascript:alert(1)",
      "&#x6a;avascript:alert(1)",
      "&#106;avascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "ftp://example.com/a",
      "https://user:pass@example.com/",
      "https://example.com/#access_token=abc",
      "https://example.com/#id_token=xyz",
      "https://example.com/?%74oken=abc",
      "https://example.com/?%2574oken=abc",
      "https://example.com/?%E0%A4%A=1",
      "https://example.com/?api_key=123",
      "https://example.com/?sessionid=123",
      "https://example.com/?sig=abc",
    ];
    const items = [];
    for (let i = 0; i < 8; i += 1) {
      for (const u of badUrls) {
        items.push(`<DT><A HREF="${u}">Bad ${i}</A>`);
      }
    }
    items.push(
      '<DT><A HREF="https://example.com/safe"><b>Safe</b> &amp; Clean</A>',
    );
    const html = `<!DOCTYPE NETSCAPE-Bookmark-file-1><DL><p><DT><H3>Work</H3><DL><p>${items.join("\n")}</DL></DL>`;
    const file = join(dir, "bookmarks.html");
    const target = join(dir, "out.json");
    await writeFile(file, html);

    const res = await importBookmarksFile({
      bookmarksFile: file,
      allowQuery: true,
      targetPath: target,
    });
    assert.equal(res.ok, true);
    assert.equal(res.format, "netscape-html");
    assert.equal(res.accepted, 1);
    assert.equal(res.rejected, badUrls.length * 8);
    assert.ok(res.rejected >= 100);
    assert.equal(res.bytesWritten, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CLI cairn import routes dry-run and --help cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-import-cli-"));
  try {
    const out = bufferWriter();
    const err = bufferWriter();
    assert.equal(
      await runMain({ argv: ["import", "--help"], stdout: out, stderr: err }),
      0,
    );
    assert.match(out.text, /cairn import --bookmarks-file/);

    const src = join(dir, "b.json");
    await writeFile(
      src,
      JSON.stringify({
        roots: { bar: { type: "folder", name: "B", children: [] } },
      }),
    );
    const out2 = bufferWriter();
    const err2 = bufferWriter();
    const code = await runMain({
      argv: ["import", "--bookmarks-file", src],
      stdout: out2,
      stderr: err2,
    });
    assert.equal(code, 0);
    const parsed = JSON.parse(out2.text);
    assert.equal(parsed.mode, "dry-run");
    assert.equal(parsed.bytesWritten, 0);
    await chmod(src, 0o600);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("defaultImportedBookmarksPath matches launcher hostDirectory across linux and darwin", () => {
  const customEnv = {
    EGO_LINUX_STATE_DIR: "/tmp/cairn-state-root",
    CAIRN_SHELL: "native",
  };
  for (const platform of ["linux", "darwin"]) {
    assert.equal(
      defaultImportedBookmarksPath(customEnv, platform),
      join(
        resolve(hostDirectory(customEnv, platform)),
        "shell",
        "bookmarks.json",
      ),
    );
  }

  const whitespaceEnv = {
    ...customEnv,
    CAIRN_STATE_DIR: "   ",
  };
  assert.equal(
    defaultImportedBookmarksPath(whitespaceEnv, "linux"),
    join(
      resolve(hostDirectory(whitespaceEnv, "linux")),
      "shell",
      "bookmarks.json",
    ),
  );

  const explicitEnv = {
    ...customEnv,
    CAIRN_STATE_DIR: "relative/state-override",
  };
  assert.equal(
    defaultImportedBookmarksPath(explicitEnv, "linux"),
    join(resolve("relative/state-override"), "shell", "bookmarks.json"),
  );
});

test("refuses --apply while shell-ctl.sock or host.sock is active, allows dry-run and stale sockets", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cairn-import-sock-"));
  const server = createServer();
  try {
    const stateDir = join(dir, "host");
    await mkdir(join(stateDir, "shell"), { recursive: true });
    const src = join(dir, "Bookmarks");
    await writeFile(
      src,
      JSON.stringify({
        roots: {
          bar: {
            type: "folder",
            name: "Bar",
            children: [
              { type: "url", name: "Safe", url: "https://example.com/" },
            ],
          },
        },
      }),
    );
    const env = { CAIRN_STATE_DIR: stateDir };
    const target = join(stateDir, "shell", "bookmarks.json");

    // Active shell-ctl.sock must allow dry-run but reject --apply.
    const sockPath = join(stateDir, "shell-ctl.sock");
    await new Promise((res) => server.listen(sockPath, res));

    const preview = await importBookmarksFile({ bookmarksFile: src, env });
    assert.equal(preview.ok, true);
    assert.equal(preview.bytesWritten, 0);
    assert.equal(preview.targetPath, target);

    const blocked = await importBookmarksFile({
      bookmarksFile: src,
      env,
      apply: true,
      expectDigest: preview.sourceDigest,
    });
    assert.deepEqual(blocked, { ok: false, code: "IMPORT_SHELL_RUNNING" });

    // Closing the server leaves either no socket or a stale socket; apply succeeds.
    await new Promise((res) => server.close(res));
    const applied = await importBookmarksFile({
      bookmarksFile: src,
      env,
      apply: true,
      expectDigest: preview.sourceDigest,
    });
    assert.equal(applied.ok, true);
    assert.equal(applied.accepted, 1);

    // Non-managed override with active CAIRN_SHELL_SOCK still blocks unless allowed.
    const server2 = createServer();
    const altSock = join(dir, "custom.sock");
    await new Promise((res) => server2.listen(altSock, res));
    try {
      const blocked2 = await importBookmarksFile({
        bookmarksFile: src,
        env: { CAIRN_STATE_DIR: stateDir, CAIRN_SHELL_SOCK: altSock },
        targetPath: join(dir, "alt.json"),
        apply: true,
        expectDigest: preview.sourceDigest,
      });
      assert.deepEqual(blocked2, { ok: false, code: "IMPORT_SHELL_RUNNING" });
    } finally {
      await new Promise((res) => server2.close(res));
    }

    // Long absent CAIRN_STATE_DIR (> Unix sun_path limit) must still allow offline apply.
    const longStateDir = join(dir, "long-state-dir-segment".repeat(6));
    assert.ok(join(longStateDir, "shell-ctl.sock").length > 120);
    await mkdir(join(longStateDir, "shell"), { recursive: true });
    const longApplied = await importBookmarksFile({
      bookmarksFile: src,
      env: { CAIRN_STATE_DIR: longStateDir },
      apply: true,
      expectDigest: preview.sourceDigest,
    });
    assert.equal(longApplied.ok, true);
    assert.equal(longApplied.accepted, 1);
  } finally {
    if (server.listening) await new Promise((res) => server.close(res));
    await rm(dir, { recursive: true, force: true });
  }
});
