// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/cairn/cairn_theme_palette.h"

#include <filesystem>
#include <fstream>
#include <iostream>
#include <string>
#include <string_view>

namespace {

using cairn::CairnThemePalette;
using cairn::GetActiveThemeId;
using cairn::GetAllThemePalettes;
using cairn::GetThemePalette;
using cairn::IsValidCinemaThemeId;
using cairn::LoadThemePreference;
using cairn::ResetActiveThemeCacheForTesting;
using cairn::ResolveInitialThemeIdForTesting;
using cairn::SaveThemePreference;
using cairn::SetActiveThemeId;

int g_failures = 0;

void ExpectTrue(bool cond, std::string_view name) {
  if (!cond) {
    std::cerr << "FAIL: " << name << "\n";
    ++g_failures;
  }
}

void ExpectEq(std::string_view actual,
              std::string_view expected,
              std::string_view name) {
  if (actual != expected) {
    std::cerr << "FAIL: " << name << "\n  expected: " << expected
              << "\n  actual:   " << actual << "\n";
    ++g_failures;
  }
}

void ExpectColorEq(cairn::ArgbColor actual,
                   cairn::ArgbColor expected,
                   std::string_view name) {
  if (actual != expected) {
    std::cerr << "FAIL: " << name << "\n  expected: 0x" << std::hex << expected
              << "\n  actual:   0x" << actual << std::dec << "\n";
    ++g_failures;
  }
}

struct ScopedTempDir {
  std::filesystem::path path;
  explicit ScopedTempDir(std::string_view suffix) {
    path = std::filesystem::temp_directory_path() /
           ("cairn_theme_palette_test_" + std::string(suffix));
    std::error_code ec;
    std::filesystem::remove_all(path, ec);
    std::filesystem::create_directories(path, ec);
  }
  ~ScopedTempDir() {
    std::error_code ec;
    std::filesystem::remove_all(path, ec);
  }
};

void TestAllSixPalettesMatchThemesCss() {
  const auto& all = GetAllThemePalettes();
  ExpectTrue(all.size() == 6, "exactly 6 cinema palettes");

  const CairnThemePalette& paper = GetThemePalette("paper");
  ExpectEq(paper.id, "paper", "paper id");
  ExpectEq(paper.display_name, "Sandstone", "paper display_name");
  ExpectTrue(!paper.is_dark, "paper is light");
  ExpectColorEq(paper.bg, 0xFFF1ECE4, "paper bg");
  ExpectColorEq(paper.surface, 0xFFFCFAF6, "paper surface");
  ExpectColorEq(paper.pill_bg, 0xFFE5DED3, "paper pill_bg");
  ExpectColorEq(paper.text, 0xFF1C1917, "paper text");
  ExpectColorEq(paper.accent, 0xFFB45309, "paper accent");

  const CairnThemePalette& dark = GetThemePalette("dark");
  ExpectEq(dark.display_name, "Obsidian", "dark display_name");
  ExpectTrue(dark.is_dark, "dark is_dark");
  ExpectColorEq(dark.bg, 0xFF0B0D12, "dark bg");
  ExpectColorEq(dark.surface, 0xFF13161E, "dark surface");
  ExpectColorEq(dark.accent, 0xFF64D2FF, "dark accent");

  const CairnThemePalette& light = GetThemePalette("light");
  ExpectEq(light.display_name, "Alabaster", "light display_name");
  ExpectTrue(!light.is_dark, "light is not dark");
  ExpectColorEq(light.bg, 0xFFF2F4F8, "light bg");
  ExpectColorEq(light.surface, 0xFFFFFFFF, "light surface");
  ExpectColorEq(light.accent, 0xFF0284C7, "light accent");

  const CairnThemePalette& aurora = GetThemePalette("aurora");
  ExpectEq(aurora.display_name, "Aurora", "aurora display_name");
  ExpectTrue(aurora.is_dark, "aurora is_dark");
  ExpectColorEq(aurora.bg, 0xFF070D16, "aurora bg");
  ExpectColorEq(aurora.surface, 0xFF0D1826, "aurora surface");
  ExpectColorEq(aurora.accent, 0xFF2DD4BF, "aurora accent");

  const CairnThemePalette& amber = GetThemePalette("amber");
  ExpectEq(amber.display_name, "Noir Gold", "amber display_name");
  ExpectTrue(amber.is_dark, "amber is_dark");
  ExpectColorEq(amber.bg, 0xFF100D0B, "amber bg");
  ExpectColorEq(amber.surface, 0xFF1A1612, "amber surface");
  ExpectColorEq(amber.accent, 0xFFF5B041, "amber accent");

  const CairnThemePalette& crimson = GetThemePalette("crimson");
  ExpectEq(crimson.display_name, "Velvet Rose", "crimson display_name");
  ExpectTrue(crimson.is_dark, "crimson is_dark");
  ExpectColorEq(crimson.bg, 0xFF110A0E, "crimson bg");
  ExpectColorEq(crimson.surface, 0xFF1D1118, "crimson surface");
  ExpectColorEq(crimson.accent, 0xFFF472B6, "crimson accent");

  // System theme resolution and unknown fallback.
  ExpectEq(GetThemePalette("system", /*system_is_dark=*/true).id, "dark",
           "system dark resolves to dark");
  ExpectEq(GetThemePalette("system", /*system_is_dark=*/false).id, "light",
           "system light resolves to light");
  ExpectEq(GetThemePalette("nonexistent").id, "paper",
           "unknown falls back to paper");
  ExpectTrue(IsValidCinemaThemeId("aurora"), "aurora valid");
  ExpectTrue(!IsValidCinemaThemeId("system"), "system not a cinema palette");
}

void TestPersistenceAndOtrGuard() {
  ScopedTempDir dir("persist");

  ExpectTrue(!LoadThemePreference(dir.path).has_value(),
             "missing file returns nullopt");

  // OTR / Incognito must skip disk write.
  ExpectTrue(!SaveThemePreference(dir.path, "aurora", /*is_off_the_record=*/true),
             "OTR skips write");
  ExpectTrue(!std::filesystem::exists(dir.path / "cairn_theme.json"),
             "OTR leaves no file");

  // Invalid theme rejected.
  ExpectTrue(!SaveThemePreference(dir.path, "bogus", /*is_off_the_record=*/false),
             "invalid theme rejected");

  // Normal atomic save + reload.
  ExpectTrue(SaveThemePreference(dir.path, "CRIMSON", /*is_off_the_record=*/false),
             "valid save succeeds");
  const auto loaded = LoadThemePreference(dir.path);
  ExpectTrue(loaded.has_value(), "loaded after save");
  if (loaded.has_value()) {
    ExpectEq(*loaded, "crimson", "saved theme normalized");
  }

  // Verify no leftover .tmp files.
  int tmp_count = 0;
  for (const auto& entry : std::filesystem::directory_iterator(dir.path)) {
    if (entry.path().extension() == ".tmp") {
      ++tmp_count;
    }
  }
  ExpectTrue(tmp_count == 0, "atomic rename leaves zero .tmp files");
}

void TestEnvInitializationPrecedence() {
  ScopedTempDir dir("env");
  ExpectEq(ResolveInitialThemeIdForTesting(dir.path, std::nullopt), "paper",
           "default without env or file is paper");

  SaveThemePreference(dir.path, "amber", /*is_off_the_record=*/false);
  ExpectEq(ResolveInitialThemeIdForTesting(dir.path, std::nullopt), "amber",
           "saved preference loaded when env unset");
  ExpectEq(ResolveInitialThemeIdForTesting(dir.path, "  AURORA "), "aurora",
           "CAIRN_THEME env overrides saved preference");
  ExpectEq(ResolveInitialThemeIdForTesting(dir.path, "invalid-env"), "amber",
           "invalid CAIRN_THEME falls back to saved preference");
}

void TestInMemoryThemeCacheOverridesEnv() {
  ResetActiveThemeCacheForTesting();
  ScopedTempDir dir("cache");

  // Seed CAIRN_THEME env to "paper", verify first lookup seeds from env,
  // then SetActiveThemeId("aurora") overrides it even while CAIRN_THEME stays set.
  setenv("CAIRN_THEME", "paper", 1);
  ExpectEq(GetActiveThemeId(dir.path), "paper",
           "initial GetActiveThemeId seeds from CAIRN_THEME");
  ExpectTrue(SetActiveThemeId(dir.path, "AURORA"),
             "SetActiveThemeId accepts valid theme");
  ExpectEq(GetActiveThemeId(dir.path), "aurora",
           "GetActiveThemeId returns updated theme despite CAIRN_THEME=paper");
  ExpectTrue(!SetActiveThemeId(dir.path, "invalid-theme"),
             "SetActiveThemeId rejects invalid theme");
  ExpectEq(GetActiveThemeId(dir.path), "aurora",
           "invalid SetActiveThemeId preserves previous cached theme");
  unsetenv("CAIRN_THEME");
  ResetActiveThemeCacheForTesting();
}

}  // namespace

int main() {
  TestAllSixPalettesMatchThemesCss();
  TestPersistenceAndOtrGuard();
  TestEnvInitializationPrecedence();
  TestInMemoryThemeCacheOverridesEnv();
  if (g_failures == 0) {
    std::cout << "ALL cairn_theme_palette_unittest PASSED\n";
    return 0;
  }
  std::cerr << g_failures << " test(s) FAILED\n";
  return 1;
}
