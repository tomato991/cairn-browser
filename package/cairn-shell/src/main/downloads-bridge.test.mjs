import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, test } from "node:test";
import {
  isBlockedExecutable,
  resolveDownloadTargetPath,
  sanitizeDownloadFilename,
} from "../../dist/lib/downloads-bridge.mjs";

const tempDirs = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

test("sanitizeDownloadFilename strips traversal, directory prefixes, and control characters", () => {
  assert.equal(sanitizeDownloadFilename("../../etc/passwd"), "passwd");
  assert.equal(sanitizeDownloadFilename("..\\..\\windows\\system32\\cmd.exe"), "cmd.exe");
  assert.equal(sanitizeDownloadFilename("...hidden\x00file.txt"), "hiddenfile.txt");
  assert.equal(sanitizeDownloadFilename("../.."), "download");
  assert.equal(sanitizeDownloadFilename("report-2026.pdf"), "report-2026.pdf");
});

test("isBlockedExecutable catches dangerous extensions, double extensions, and executable MIME types", () => {
  for (const name of [
    "install.sh",
    "payload.bin",
    "setup.run",
    "Cairn.AppImage",
    "cairn.deb",
    "installer.exe",
    "setup.msi",
    "run.bat",
    "archive.exe.txt",
    "script.sh.png",
  ]) {
    assert.equal(isBlockedExecutable(name), true, `Expected ${name} to be blocked`);
  }

  assert.equal(isBlockedExecutable("notes.txt", "application/x-sh"), true);
  assert.equal(isBlockedExecutable("manual.pdf", "application/pdf"), false);
  assert.equal(isBlockedExecutable("release.tar.gz", "application/gzip"), false);
  assert.equal(isBlockedExecutable("run-summary.md", "text/markdown"), false);
});

test("resolveDownloadTargetPath keeps files inside <stateDir>/downloads/tasks/<spaceId> and deduplicates", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "cairn-shell-dl-"));
  tempDirs.push(stateDir);

  const first = resolveDownloadTargetPath(stateDir, "../evil-space", "../../report.pdf");
  const expectedSpaceDir = resolve(stateDir, "downloads", "tasks", "evil-space");
  assert.equal(first.dir, expectedSpaceDir);
  assert.equal(first.targetPath, join(expectedSpaceDir, "report.pdf"));

  const dotDot = resolveDownloadTargetPath(stateDir, "..", "notes.txt");
  assert.equal(dotDot.dir, resolve(stateDir, "downloads", "tasks", "default"));

  const { mkdir } = await import("node:fs/promises");
  await mkdir(first.dir, { recursive: true, mode: 0o700 });
  await writeFile(first.targetPath, "pdf-bytes");

  const second = resolveDownloadTargetPath(stateDir, "../evil-space", "report.pdf");
  assert.equal(second.filename, "report (1).pdf");
  assert.equal(second.targetPath, join(expectedSpaceDir, "report (1).pdf"));
});
