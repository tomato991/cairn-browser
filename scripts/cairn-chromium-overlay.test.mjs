import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const overlay = join(import.meta.dirname, "../cairn-chromium");

// Preserve the two Chromium 159.0.8154.58 source ranges at their real offsets.
// The descriptor, helper and copyright retain Chromium even in the branded file.
function fixture(product) {
  const lines = Array(1213).fill("");
  lines[0] = "<!-- Copyright 2026 The Chromium Authors -->";
  lines[1] = "<grit>";
  lines[293] = '      <if expr="_is_chrome_for_testing_branded"><then></then>';
  lines.splice(
    294,
    12,
    ...`        <else>
          <message name="IDS_PRODUCT_NAME" desc="The Chrome application name" translateable="false">
            ${product}
          </message>
          <message name="IDS_SHORT_PRODUCT_NAME" desc="The Chrome application short name." translateable="false">
            ${product}
          </message>
        </else>
      </if>
      <message name="IDS_APP_MENU_YOUR_CHROME_HEADER" desc="Header title for the Your Chromium section in the main App Menu">
        Your ${product}
      </message>`.split("\n"),
  );
  lines.splice(
    1203,
    7,
    ...`      <if expr="is_macosx">
        <message name="IDS_APP_MENU_PRODUCT_NAME" desc="The application's short name, used for the Mac's application menu, activity monitor, etc. This should be less than 16 characters. Example: Chrome, not Google Chrome." translateable="false">
          ${product}
        </message>
        <message name="IDS_HELPER_NAME" desc="The helper application's name.  Should contain the Chrome application name (IDS_PRODUCT_NAME). Example: Google Chrome Helper.">
          Chromium Helper
        </message>`.split("\n"),
  );
  lines[1210] = "      </if>";
  lines[1211] = "</grit>";
  return lines.join("\n");
}

test("overlay script parses", () => {
  execFileSync("bash", ["-n", join(overlay, "apply_overlay.sh")]);
});

test("0005 brands only four product labels and reverts byte-for-byte", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "cairn overlay-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "chrome/app"), { recursive: true });
  const file = join(cwd, "chrome/app/chromium_strings.grd");
  const input = readFileSync(
    join(overlay, "patches/0005-brand-cairn-product-strings.patch"),
  );
  const original = fixture("Chromium");
  const branded = fixture("Cairn");
  writeFileSync(file, original);
  function patch(...args) {
    execFileSync("patch", ["-p1", "-F", "0", "--force", ...args], {
      cwd,
      input,
    });
  }

  patch("--dry-run");
  assert.equal(readFileSync(file, "utf8"), original);
  patch();
  assert.equal(readFileSync(file, "utf8"), branded);
  patch("-R", "--dry-run");
  assert.equal(readFileSync(file, "utf8"), branded);
  patch("-R");
  assert.equal(readFileSync(file, "utf8"), original);
});

test("0007 replaces only product art and localized infobar branding", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "cairn icons-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const input = readFileSync(
    join(overlay, "patches/0007-brand-cairn-product-icons-and-default-browser-prompt.patch"),
    "utf8",
  );
  const paths = [
    "components/vector_icons/chromium/product_refresh.icon",
    "components/vector_icons/chromium/product.icon",
    "components/omnibox/browser/vector_icons/chrome_product.icon",
    "components/omnibox/browser/vector_icons/product_chrome_refresh_old.icon",
    "chrome/browser/ui/startup/default_browser_prompt/default_browser_infobar_delegate.cc",
    "chrome/browser/ui/infobars/browser_infobar_registry.cc",
    "chrome/browser/ui/startup/default_browser_prompt/default_browser_infobar_manager.cc",
  ];
  const lineCounts = [0, 0, 0, 0, 95, 656, 312];
  const chromiumSource = process.env.CAIRN_CHROMIUM_159_SOURCE;
  const originals = new Map();
  assert.deepEqual([...input.matchAll(/^--- a\/(.+)$/gm)].map((m) => m[1]), paths);
  for (const [i, path] of paths.entries()) {
    const section = input.split("diff --git ")[i + 1];
    // Offline: full icon preimages and exact C++ hunk ranges at upstream offsets.
    const lines = Array(lineCounts[i]).fill("");
    for (const [, start, hunk] of section.matchAll(/^@@ -(\d+),\d+ \+[^@]+@@\n((?:(?:^[ +-].*|^)\n)+)/gm)) {
      let line = Number(start) - 1;
      for (const entry of hunk.slice(0, -1).split("\n")) {
        if (entry[0] !== "+") lines[line++] = entry.slice(1);
      }
    }
    assert.ok(lines.length > 0, path);
    const original = chromiumSource
      ? readFileSync(join(chromiumSource, path))
      : Buffer.from(lines.map((line) => line ?? "").join("\n") + "\n");
    originals.set(path, original);
    mkdirSync(join(cwd, path, ".."), { recursive: true });
    writeFileSync(join(cwd, path), original);
  }
  function patch(...args) {
    const log = execFileSync("patch", ["-p1", "-F", "0", "--force", ...args], {
      cwd,
      input,
      encoding: "utf8",
    });
    assert.doesNotMatch(log, /fuzz|offset/i);
  }
  patch("--dry-run");
  patch();
  for (const [i, path] of paths.slice(0, 4).entries()) {
    const icon = readFileSync(join(cwd, path), "utf8");
    const art = icon.replace(/^\/\/.*$/gm, "").trim();
    assert.match(art, new RegExp("^CANVAS_DIMENSIONS, " + (i === 3 ? 15 : 24) + ","));
    assert.match(art, /\bCLOSE$/);
    const arity = {
      CANVAS_DIMENSIONS: 1, NEW_PATH: 0, FILL_RULE_NONZERO: 0, PATH_COLOR_ARGB: 4,
      ROUND_RECT: 5, MOVE_TO: 2, LINE_TO: 2, CLOSE: 0,
    };
    const tokens = art.split(",").map((token) => token.trim());
    while (tokens.length) {
      const command = tokens.shift();
      assert.ok(Object.hasOwn(arity, command), command);
      for (let j = 0; j < arity[command]; j++) {
        assert.match(tokens.shift() ?? "", /^(?:0x[0-9A-F]{2}|\d+(?:\.\d+)?)$/);
      }
    }
    if (i === 0) {
      assert.match(art, /0x0B, 0x0F, 0x19/);
      assert.match(art, /0x64, 0xD2, 0xFF/);
      assert.doesNotMatch(art, /0x1A, 0x73, 0xE8|0x19, 0x67, 0xD2|0x66, 0x9D, 0xF6|0xAE, 0xCB, 0xFA/);
    } else {
      assert.doesNotMatch(art, /PATH_COLOR_ARGB/);
    }
  }
  const delegate = readFileSync(join(cwd, paths[4]), "utf8");
  const message = delegate.match(/GetMessageText\(\) const \{[^}]+\}/)?.[0] ?? "";
  assert.match(message, /IDS_DEFAULT_BROWSER_PIN_INFOBAR_TEXT[\s\S]+IDS_DEFAULT_BROWSER_INFOBAR_TEXT/);
  assert.match(message, /base::ReplaceSubstringsAfterOffset\(&text, 0, u"Chromium", u"Cairn"\);/);
  const registry = readFileSync(join(cwd, paths[5]), "utf8");
  assert.match(registry, /base::ReplaceSubstringsAfterOffset\(&default_browser_text, 0, u"Chromium",\s+u"Cairn"\);/);
  const manager = readFileSync(join(cwd, paths[6]), "utf8");
  assert.match(manager, /IDS_DEFAULT_BROWSER_PIN_INFOBAR_TEXT[\s\S]+base::ReplaceSubstringsAfterOffset\(&text, 0, u"Chromium", u"Cairn"\);/);
  patch("-R", "--dry-run");
  patch("-R");
  for (const [path, original] of originals) {
    assert.deepEqual(readFileSync(join(cwd, path)), original, path);
  }
});

test("CairnAgentOverlayHostView and patch 0011 prevent null-target RootView::UpdateCursor crashes", () => {
  const header = readFileSync(
    join(overlay, "src/chrome/browser/ui/views/cairn/cairn_agent_overlay_view.h"),
    "utf8",
  );
  const impl = readFileSync(
    join(overlay, "src/chrome/browser/ui/views/cairn/cairn_agent_overlay_view.cc"),
    "utf8",
  );
  const patch0011 = readFileSync(
    join(overlay, "patches/0011-harden-views-null-target.patch"),
    "utf8",
  );
  assert.match(header, /bool DoesIntersectRect\(const views::View\* target,\s+const gfx::Rect& rect\) const override;/);
  assert.match(header, /base::ScopedObservation<CairnAgentOverlayController,/);
  assert.match(impl, /kViewIgnoredByLayoutKey/);
  assert.match(impl, /overlay_observation_\.Reset\(\);\s+SetEventTargeter\(nullptr\);/);
  assert.match(impl, /SetCanProcessEventsWithinSubtree\(active\);/);
  assert.match(impl, /FindInteractiveChild/);
  assert.match(patch0011, /RootView::UpdateCursor[\s\S]*if \(!v\)/);
  assert.match(patch0011, /if \(raw_view && mouse_move_handler_/);
  assert.match(patch0011, /if \(!cur_view\)/);
  assert.match(patch0011, /children\(\)\.back\(\) != cairn_agent_overlay_host_/);
});
