import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

const script = join(
  import.meta.dirname,
  "../cairn-chromium/extract_runtime_bundle.sh",
);

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "cairn bundle-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const src = join(root, "out/Release");
  const dest = join(root, "runtime");
  const assets = join(root, "assets");
  function put(path, data = "ok", mode = 0o644) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, data, { mode });
  }
  function mac(name = "Chromium") {
    const contents = join(src, name + ".app/Contents");
    const versions = join(
      contents,
      "Frameworks",
      name + " Framework.framework/Versions",
    );
    put(join(versions, "159/payload"));
    symlinkSync("159", join(versions, "Current"));
    put(join(contents, "MacOS", name), "exe", 0o755);
    put(join(contents, "Info.plist"));
    put(join(assets, "home.html"));
    put(join(assets, "studio/3d-studio.html"));
    put(join(assets, "themes/blue.css"));
    return contents;
  }
  function run(...args) {
    const result = spawnSync("bash", [script, ...args, src, dest], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: root + ":" + process.env.PATH,
        TEST_ROOT: root,
      },
    });
    assert.ifError(result.error);
    return result;
  }
  return { root, src, dest, assets, mac, put, run };
}

test("bundle script parses", () => {
  const r = spawnSync("bash", ["-n", script], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
});

test("Linux retains ELF allowlist, strip, locales and clean", (t) => {
  const { root, src, dest, put, run } = fixture(t);
  for (const file of [
    "chrome_crashpad_handler",
    "libEGL.so",
    "libGLESv2.so",
    "libvk_swiftshader.so",
    "icudtl.dat",
    "vk_swiftshader_icd.json",
    "v8_context_snapshot.bin",
    "locales/en-US.pak",
    "locales/zh-TW.pak",
    "locales/zh-CN.pak",
    "data.pak",
    "junk.o",
  ])
    put(join(src, file));
  put(join(src, "chrome"), "\x7fELF", 0o755);
  put(
    join(root, "strip"),
    '#!/bin/sh\necho "$@" >> "$TEST_ROOT/strip.log"\n',
    0o755,
  );
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.ok(statSync(join(dest, "chrome")).mode & 0o111);
  assert.ok(existsSync(join(dest, "data.pak")));
  assert.ok(!existsSync(join(dest, "junk.o")));
  assert.ok(existsSync(join(dest, "locales/zh-CN.pak")));
  assert.notEqual(run("--macos-app").status, 0);
  const next = run("--strip", "--clean", "--en-us-only");
  assert.equal(next.status, 0, next.stderr);
  assert.equal(
    readFileSync(join(root, "strip.log"), "utf8"),
    "--strip-unneeded " + join(dest, "chrome") + "\n",
  );
  assert.ok(existsSync(join(dest, "locales/en-US.pak")));
  assert.ok(!existsSync(join(dest, "locales/zh-TW.pak")));
  rmSync(join(src, "icudtl.dat"));
  assert.notEqual(run().status, 0);
});

test("auto-detected app keeps framework symlinks and embeds assets", (t) => {
  const { mac, dest, assets, run } = fixture(t);
  mac();
  const r = run("--assets-dir", assets);
  assert.equal(r.status, 0, r.stderr);
  const contents = join(dest, "Chromium.app/Contents");
  const link = join(
    contents,
    "Frameworks/Chromium Framework.framework/Versions/Current",
  );
  assert.equal(readlinkSync(link), "159");
  assert.ok(existsSync(join(link, "payload")));
  assert.ok(statSync(join(contents, "MacOS/Chromium")).mode & 0o111);
  assert.ok(existsSync(join(contents, "Info.plist")));
  for (const rel of ["home.html", "studio/3d-studio.html", "themes/blue.css"]) {
    assert.equal(
      readFileSync(join(contents, "Resources/cairn-assets", rel), "utf8"),
      "ok",
    );
  }
});

test("Cairn wins over Chromium; ad-hoc verification failure blocks replacement", (t) => {
  const { mac, root, dest, put, run } = fixture(t);
  mac();
  const source = mac("Cairn");
  put(
    join(root, "codesign"),
    `#!/bin/sh
case "$*" in
  "--force --deep --sign - "*/Cairn.app) touch "$5/signed" ;;
  "--verify --deep --strict "*/Cairn.app) test -f "$4/signed" && test ! -f "$TEST_ROOT/fail" ;;
  *) exit 2 ;;
esac
`,
    0o755,
  );
  const r = run("--macos-app", "--ad-hoc-sign");
  assert.equal(r.status, 0, r.stderr);
  const app = join(dest, "Cairn.app");
  assert.ok(existsSync(join(app, "signed")));
  assert.ok(!existsSync(join(dest, "Chromium.app")));
  put(join(root, "fail"));
  put(join(source, "Info.plist"), "bad");
  assert.notEqual(run("--ad-hoc-sign").status, 0);
  assert.equal(readFileSync(join(app, "Contents/Info.plist"), "utf8"), "ok");
});

test("missing app or asset inputs fail before --clean", (t) => {
  const { mac, assets, dest, put, run } = fixture(t);
  const source = mac();
  const keep = join(dest, "keep");
  put(keep);
  for (const file of [
    join(assets, "home.html"),
    join(assets, "studio/3d-studio.html"),
    join(source, "Info.plist"),
    join(source, "MacOS/Chromium"),
  ]) {
    rmSync(file);
    assert.notEqual(run("--clean", "--assets-dir", assets).status, 0);
    assert.ok(existsSync(keep));
    put(file);
  }
  assert.notEqual(run("--macos-app").status, 0);
});

test("app clean replaces stale files but never follows a Resources symlink", (t) => {
  const { mac, dest, assets, root, put, run } = fixture(t);
  const contents = mac();
  const keep = join(root, "other/cairn-assets/keep");
  put(keep);
  const stale = join(dest, ".stale");
  put(stale);
  const link = join(contents, "Resources");
  symlinkSync(join(root, "other"), link);
  assert.notEqual(run("--clean", "--assets-dir", assets).status, 0);
  assert.ok(existsSync(keep));
  assert.ok(existsSync(stale));
  rmSync(link);
  const r = run("--clean", "--assets-dir", assets);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!existsSync(stale));
  assert.ok(
    existsSync(
      join(dest, "Chromium.app/Contents/Resources/cairn-assets/home.html"),
    ),
  );
});
