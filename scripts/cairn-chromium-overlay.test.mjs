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
