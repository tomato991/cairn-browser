import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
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

test("unbranded staging does not set the canonical profile key", (t) => {
  const { root, mac, dest, put, run } = fixture(t);
  const src = mac();
  const input = join(src, "Info.plist");
  const output = join(dest, "Chromium.app/Contents/Info.plist");
  const icon = join(root, "custom.icns");
  put(icon);
  for (const product of [undefined, "Existing/Directory"]) {
    const body = product
      ? "<key>CrProductDirName</key><string>" + product + "</string>"
      : "";
    const plist = "<plist version='1.0'><dict>" + body + "</dict></plist>";
    put(input, plist);
    let result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(output, "utf8"), plist);
    result = run("--icon", icon);
    assert.equal(result.status, 0, result.stderr);
    const staged = readFileSync(output, "utf8");
    if (product)
      assert.match(
        staged,
        /<key>CrProductDirName<\/key>\s*<string>Existing\/Directory<\/string>/,
      );
    else assert.doesNotMatch(staged, /CrProductDirName/);
  }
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

test("macOS du only visits the final app, not unreadable neighbors", (t) => {
  const { mac, root, dest, put, run } = fixture(t);
  mac();
  const neighbor = join(dest, "Other.app");
  put(join(neighbor, "sentinel"));
  put(
    join(root, "du"),
    '#!/bin/sh\nfor arg; do :; done\necho "$arg" >> "$TEST_ROOT/du.log"\nexec /usr/bin/du "$@"\n',
    0o755,
  );
  chmodSync(neighbor, 0);
  try {
    const r = run();
    assert.equal(r.status, 0, r.stderr);
    const expected = realpathSync(join(dest, "Chromium.app"));
    const visits = readFileSync(join(root, "du.log"), "utf8")
      .trim()
      .split("\n");
    assert.deepEqual([...new Set(visits)], [expected]);
  } finally {
    chmodSync(neighbor, 0o755);
  }
  assert.equal(readFileSync(join(neighbor, "sentinel"), "utf8"), "ok");
});

test("--clean rejects shared roots, even through an alias or before mkdir", (t) => {
  const { root, mac, src, put } = fixture(t);
  mac();
  const home = join(root, "mock-home");
  const apps = join(home, "Applications");
  const alias = join(root, "alias");
  put(join(home, "keep"));
  symlinkSync(home, alias);
  function reject(path) {
    const r = spawnSync("bash", [script, "--clean", src, path], {
      encoding: "utf8",
      env: { ...process.env, HOME: home },
    });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /refusing to clean shared/);
    assert.equal(readFileSync(join(home, "keep"), "utf8"), "ok");
  }
  reject(join(alias, "Applications"));
  assert.ok(!existsSync(apps));
  put(join(apps, "keep"));
  reject(join(alias, "Applications"));
  reject(apps + "/..");
  assert.equal(readFileSync(join(apps, "keep"), "utf8"), "ok");
});

test("macOS branding removes catalog precedence and preserves localized credits before signing", (t) => {
  const { root, mac, assets, dest, put, run } = fixture(t);
  const src = mac();
  const input = join(root, "original.icns");
  const bytes = Buffer.from([0x69, 0x63, 0x6e, 0x73, 0, 0xff]);
  put(input, bytes);
  put(
    join(src, "Info.plist"),
    "<plist version='1.0'><dict>" +
      "<key>CFBundleExecutable</key><string>Chromium</string>" +
      "<key>CFBundleIconName</key><string>AppIcon</string>" +
      "<key>CrProductDirName</key><string>Chromium</string>" +
      "<key>LSHasLocalizedDisplayName</key><integer>1</integer>" +
      "</dict></plist>",
  );
  put(join(src, "Resources/Assets.car"), "catalog");
  put(join(src, "Resources/app.icns"), "blue");
  const copyright = "Copyright 2026 The Chromium Authors.";
  const locales = [
    ["en", "Shortcut", "Once Chromium has access", "utf8"],
    ["zh_CN", "快捷方式", "一旦 Chromium 获得了使用权限", "utf16le"],
  ];
  function strings(product, shortcut, permission, enc) {
    return Buffer.from(
      (enc === "utf16le" ? "\ufeff" : "") +
        '"Chromium Shortcut" = "' +
        product +
        " " +
        shortcut +
        '";\n' +
        'CFBundleGetInfoString = "' +
        product +
        " 159, " +
        copyright +
        '";\n' +
        'NSCameraUsageDescription = "' +
        permission.replace("Chromium", product) +
        '";\n' +
        'NSHumanReadableCopyright = "' +
        copyright +
        '";\n',
      enc,
    );
  }
  for (const [lang, ...args] of locales)
    put(
      join(src, "Resources", lang + ".lproj/InfoPlist.strings"),
      strings("Chromium", ...args),
    );
  put(
    join(root, "codesign"),
    '#!/bin/sh\nfor app; do :; done\ncd "$app/Contents/Resources" || exit 1\n' +
      "grep -A1 '<key>CrProductDirName</key>' ../Info.plist | grep -q '<string>Cairn/Chromium</string>' || exit 1\n" +
      'test ! -e Assets.car && cmp app.icns "$TEST_ROOT/original.icns" && cmp app.icns cairn.icns && grep -q "Cairn Shortcut" en.lproj/InfoPlist.strings\n',
    0o755,
  );
  const r = run(
    "--brand-as-cairn",
    "--icon",
    input,
    "--assets-dir",
    assets,
    "--ad-hoc-sign",
  );
  assert.equal(r.status, 0, r.stderr);
  const app = join(dest, "Cairn.app/Contents");
  const resources = join(app, "Resources");
  const plist = readFileSync(join(app, "Info.plist"), "utf8");
  assert.doesNotMatch(plist, /CFBundleIconName|LSHasLocalizedDisplayName/);
  assert.match(plist, /CFBundleIconFile<\/key>\s*<string>cairn\.icns</);
  assert.match(
    plist,
    /<key>CrProductDirName<\/key>\s*<string>Cairn\/Chromium<\/string>/,
  );
  assert.match(plist, /CFBundleExecutable<\/key>\s*<string>Chromium</);
  assert.ok(existsSync(join(app, "MacOS/Chromium")));
  assert.ok(
    existsSync(
      join(
        app,
        "Frameworks/Chromium Framework.framework/Versions/Current/payload",
      ),
    ),
  );
  assert.ok(!existsSync(join(resources, "Assets.car")));
  for (const icon of ["app.icns", "cairn.icns"])
    assert.deepEqual(readFileSync(join(resources, icon)), bytes);
  for (const [lang, ...args] of locales)
    assert.deepEqual(
      readFileSync(join(resources, lang + ".lproj/InfoPlist.strings")),
      strings("Cairn", ...args),
    );
  assert.equal(
    readFileSync(join(src, "Resources/Assets.car"), "utf8"),
    "catalog",
  );
  const restaged = join(root, "restaged");
  const again = spawnSync(
    "bash",
    [script, "--brand-as-cairn", dest, restaged],
    { encoding: "utf8" },
  );
  assert.equal(again.status, 0, again.stderr);
  const en = "en.lproj/InfoPlist.strings";
  assert.deepEqual(
    readFileSync(join(restaged, "Cairn.app/Contents/Resources", en)),
    readFileSync(join(resources, en)),
  );

  const neighbor = join(root, "external/InfoPlist.strings");
  put(neighbor, 'CFBundleName = "Chromium";');
  symlinkSync(dirname(neighbor), join(src, "Resources/fr.lproj"));
  assert.notEqual(run("--brand-as-cairn").status, 0);
  assert.equal(readFileSync(neighbor, "utf8"), 'CFBundleName = "Chromium";');
});
