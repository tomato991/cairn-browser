// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_THEME_PALETTE_H_
#define CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_THEME_PALETTE_H_

#include <cstdint>
#include <filesystem>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace cairn {

// 32-bit ARGB color value, layout-compatible with SkColor.
using ArgbColor = uint32_t;

struct CairnThemePalette {
  std::string_view id;
  std::string_view display_name;
  bool is_dark = false;
  ArgbColor bg = 0;
  ArgbColor surface = 0;
  ArgbColor pill_bg = 0;
  ArgbColor border = 0;
  ArgbColor text = 0;
  ArgbColor muted = 0;
  ArgbColor accent = 0;
  ArgbColor dot = 0;
  ArgbColor orb_inner = 0;
  ArgbColor orb_outer = 0;
};

inline constexpr std::string_view kDefaultThemeId = "paper";
inline constexpr std::string_view kSystemThemeId = "system";
inline constexpr std::string_view kThemeConfigFilename = "cairn_theme.json";

// Returns all 6 Cinema theme palettes in canonical menu order.
const std::vector<CairnThemePalette>& GetAllThemePalettes();

// Returns true if |theme_id| is one of the 6 Cinema themes.
bool IsValidCinemaThemeId(std::string_view theme_id);

// Returns true if |theme_id| is one of the 6 Cinema themes or "system".
bool IsValidThemePreferenceId(std::string_view theme_id);

// Normalizes an arbitrary theme string (case-insensitive, trimmed).
// Returns std::nullopt if not recognized.
std::optional<std::string> NormalizeThemeId(std::string_view raw);

// Looks up a Cinema theme palette by |theme_id|. If |theme_id| is "system",
// resolves to "dark" when |system_is_dark| is true, else "light".
// Unknown IDs fall back to kDefaultThemeId ("paper").
const CairnThemePalette& GetThemePalette(std::string_view theme_id,
                                         bool system_is_dark = false);

// Reads theme preference from <profile_dir>/cairn_theme.json.
std::optional<std::string> LoadThemePreference(
    const std::filesystem::path& profile_dir);

// Atomically writes theme preference to <profile_dir>/cairn_theme.json using
// temp file + rename. Returns false and skips disk write when
// |is_off_the_record| is true or |profile_dir| is empty or |theme_id| is invalid.
bool SaveThemePreference(const std::filesystem::path& profile_dir,
                         std::string_view theme_id,
                         bool is_off_the_record);

// Resolves initial theme ID from:
// 1. CAIRN_THEME environment variable (if set and valid),
// 2. <profile_dir>/cairn_theme.json (if present and valid),
// 3. kDefaultThemeId ("paper").
std::string ResolveInitialThemeId(const std::filesystem::path& profile_dir);

// Resolves initial theme ID with an explicit env override for testing.
std::string ResolveInitialThemeIdForTesting(
    const std::filesystem::path& profile_dir,
    std::optional<std::string_view> env_override);

// Thread-safe in-memory profile-keyed active theme state.
// On first lookup for |profile_dir|, seeds from ResolveInitialThemeId().
// Subsequent calls return the cached value without reading env or disk.
std::string GetActiveThemeId(const std::filesystem::path& profile_dir);

// Immediately updates the in-memory active theme ID for |profile_dir|.
// Returns false if |theme_id| is invalid.
bool SetActiveThemeId(const std::filesystem::path& profile_dir,
                      std::string_view theme_id);

// Clears the in-memory active theme cache (for unit tests).
void ResetActiveThemeCacheForTesting();

}  // namespace cairn

#endif  // CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_THEME_PALETTE_H_
