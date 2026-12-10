import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const repoRoot = dirname(
  dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url))))),
);
const skillBuildDeb = join(
  repoRoot,
  "skills",
  "cairn-browser",
  "scripts",
  "build-deb.sh",
);
const pluginBuildDeb = join(
  repoRoot,
  "plugins",
  "cairn",
  "skills",
  "cairn-browser",
  "scripts",
  "build-deb.sh",
);
const ciWorkflowPath = join(repoRoot, ".github", "workflows", "ci.yml");

test("build-deb.sh copies pass sh -n and stay byte-for-byte identical", async () => {
  await execFileAsync("sh", ["-n", skillBuildDeb]);
  await execFileAsync("sh", ["-n", pluginBuildDeb]);

  const [skillContent, pluginContent] = await Promise.all([
    readFile(skillBuildDeb, "utf8"),
    readFile(pluginBuildDeb, "utf8"),
  ]);
  assert.equal(pluginContent, skillContent);
  assert.match(skillContent, /^StartupNotify=true$/m);
  assert.match(skillContent, /^StartupWMClass=cairn-shell$/m);
});

test("build-deb.sh routes open and theme through cairn-fast-open", async () => {
  const script = await readFile(skillBuildDeb, "utf8");
  assert.match(
    script,
    /case "\$\{1:-\}" in\s*\nopen \| theme\)\s*\n\s*if \[ -x "\$HOME_DIR\/lib\/out\/bin\/cairn-fast-open" \]; then/,
  );
});

test("build-deb.sh stages slim stripped node binary with smoke check", async () => {
  const script = await readFile(skillBuildDeb, "utf8");
  assert.match(script, /^NODE_STRIP=\$\{CAIRN_BUNDLE_NODE_STRIP:-1\}$/m);
  assert.doesNotMatch(script, /cp -a "\$NODE_SRC"/);
  assert.match(script, /mkdir -p[\s\S]*?"\$PKG\/opt\/cairn\/node\/bin"/);
  assert.match(script, /cp "\$NODE_BIN" "\$PKG\/opt\/cairn\/node\/bin\/node"/);
  assert.match(
    script,
    /strip --strip-unneeded "\$PKG\/opt\/cairn\/node\/bin\/node"/,
  );
  assert.match(
    script,
    /"\$PKG\/opt\/cairn\/node\/bin\/node" -e "process\.exit\(0\)"/,
  );
});

test("build-deb.sh guards AppArmor abi/4.0 profile installation and removal", async () => {
  const script = await readFile(skillBuildDeb, "utf8");
  assert.doesNotMatch(script, /\$PKG\/etc\/apparmor\.d\/cairn/);
  assert.match(
    script,
    /cat >"\$PKG\/opt\/cairn\/shell\/apparmor-cairn" <<'APPARMOR'\nabi <abi\/4\.0>,\ninclude <tunables\/global>\n\nprofile cairn \/opt\/cairn\/shell\/electron flags=\(unconfined\) \{/,
  );
  assert.match(
    script,
    /if \[ -f \/opt\/cairn\/shell\/apparmor-cairn \] && \[ -f \/etc\/apparmor\.d\/abi\/4\.0 \]; then[\s\S]*?apparmor_parser -r -T -W \/etc\/apparmor\.d\/cairn/,
  );
  assert.match(
    script,
    /remove \| purge\)[\s\S]*?if \[ -f \/etc\/apparmor\.d\/cairn \]; then[\s\S]*?apparmor_parser -R \/etc\/apparmor\.d\/cairn[\s\S]*?rm -f \/etc\/apparmor\.d\/cairn/,
  );
});

test("ci.yml tests cairn-shell, pins Castlabs Electron SHA-256, and uses cairn release names", async () => {
  const ci = await readFile(ciWorkflowPath, "utf8");
  assert.match(ci, /working-directory: package\/cairn-shell/);
  assert.match(ci, /npm run test && node --test src\/ui\/ui\.test\.mjs/);
  assert.match(
    ci,
    /https:\/\/github\.com\/castlabs\/electron-releases\/releases\/download\/v45\.5\.0%2Bwvcus\/electron-v45\.5\.0\+wvcus-linux-x64\.zip/,
  );
  assert.match(
    ci,
    /e935b347a661ad4f12714fae91bdc63d3be650bc2742d20485114f13a600914f\s+\$tmp_zip" \| sha256sum -c -/,
  );
  assert.match(
    ci,
    /CAIRN_SHELL_ELECTRON_DIR="\$HOME\/\.cache\/cairn\/electron-shell\/v45\.5\.0\+wvcus"/,
  );
  assert.match(ci, /cairn-release-payload/);
  assert.match(ci, /cairn-\$\{release_tag\}\.zip/);
  assert.doesNotMatch(ci, /ego-browser-release-payload/);
  assert.doesNotMatch(ci, /ego-browser-\$\{?release_tag\}?\.zip/);
});

test("build-deb.sh declares Suggests for system browsers and does not bundle Chrome by default", async () => {
  const script = await readFile(skillBuildDeb, "utf8");
  const suggestsMatches = script.match(
    /^Suggests: google-chrome-stable \| brave-browser \| firefox$/gm,
  );
  assert.equal(suggestsMatches?.length, 2);
  assert.match(
    script,
    /if \[ "\$BUNDLE_SHELL" = "1" \]; then\s*\n\s*BUNDLE_CHROME=\$\{CAIRN_BUNDLE_CHROME:-\$\{EGO_BUNDLE_CHROME:-0\}\}/,
  );
  assert.doesNotMatch(script, /dl\.google\.com\/linux\/direct\/google-chrome/);
});
