// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/cairn/cairn_theme_palette.h"

#include <algorithm>
#include <atomic>
#include <cctype>
#include <cstdlib>
#include <fstream>
#include <mutex>
#include <sstream>
#include <system_error>
#include <unordered_map>

#if defined(_WIN32)
#include <process.h>
#else
#include <unistd.h>
#endif

namespace cairn {
namespace {

unsigned long long CurrentProcessId() {
#if defined(_WIN32)
  return static_cast<unsigned long long>(_getpid());
#else
  return static_cast<unsigned long long>(getpid());
#endif
}

std::string TrimAndLower(std::string_view input) {
  size_t start = 0;
  while (start < input.size() &&
         std::isspace(static_cast<unsigned char>(input[start]))) {
    ++start;
  }
  size_t end = input.size();
  while (end > start &&
         std::isspace(static_cast<unsigned char>(input[end - 1]))) {
    --end;
  }
  std::string out;
  out.reserve(end - start);
  for (size_t i = start; i < end; ++i) {
    out.push_back(
        static_cast<char>(std::tolower(static_cast<unsigned char>(input[i]))));
  }
  return out;
}

std::optional<std::string> ExtractJsonThemeField(std::string_view json) {
  const size_t key_pos = json.find("\"theme\"");
  if (key_pos == std::string_view::npos) {
    return std::nullopt;
  }
  const size_t colon_pos = json.find(':', key_pos + 7);
  if (colon_pos == std::string_view::npos) {
    return std::nullopt;
  }
  const size_t open_quote = json.find('"', colon_pos + 1);
  if (open_quote == std::string_view::npos) {
    return std::nullopt;
  }
  const size_t close_quote = json.find('"', open_quote + 1);
  if (close_quote == std::string_view::npos) {
    return std::nullopt;
  }
  return NormalizeThemeId(
      json.substr(open_quote + 1, close_quote - open_quote - 1));
}

}  // namespace

const std::vector<CairnThemePalette>& GetAllThemePalettes() {
  static const std::vector<CairnThemePalette>* const kPalettes =
      new std::vector<CairnThemePalette>{
          {
              .id = "paper",
              .display_name = "Sandstone",
              .is_dark = false,
              .bg = 0xFFF1ECE4,
              .surface = 0xFFFCFAF6,
              .pill_bg = 0xFFE5DED3,
              .border = 0x1F1C1917,
              .text = 0xFF1C1917,
              .muted = 0xFF57534E,
              .accent = 0xFFB45309,
              .dot = 0xFFB45309,
              .orb_inner = 0xFFFCFAF6,
              .orb_outer = 0xFFB45309,
          },
          {
              .id = "dark",
              .display_name = "Obsidian",
              .is_dark = true,
              .bg = 0xFF0B0D12,
              .surface = 0xFF13161E,
              .pill_bg = 0xFF1B202C,
              .border = 0x1AFFFFFF,
              .text = 0xFFF4F6FA,
              .muted = 0xFF9AA9BE,
              .accent = 0xFF64D2FF,
              .dot = 0xFF64D2FF,
              .orb_inner = 0xFF64D2FF,
              .orb_outer = 0xFF0B0D12,
          },
          {
              .id = "light",
              .display_name = "Alabaster",
              .is_dark = false,
              .bg = 0xFFF2F4F8,
              .surface = 0xFFFFFFFF,
              .pill_bg = 0xFFE6EAF1,
              .border = 0x1C0F172A,
              .text = 0xFF0F172A,
              .muted = 0xFF475569,
              .accent = 0xFF0284C7,
              .dot = 0xFF0284C7,
              .orb_inner = 0xFFFFFFFF,
              .orb_outer = 0xFF0284C7,
          },
          {
              .id = "aurora",
              .display_name = "Aurora",
              .is_dark = true,
              .bg = 0xFF070D16,
              .surface = 0xFF0D1826,
              .pill_bg = 0xFF132236,
              .border = 0x292DD4BF,
              .text = 0xFFECFEFF,
              .muted = 0xFF8EC5D6,
              .accent = 0xFF2DD4BF,
              .dot = 0xFF2DD4BF,
              .orb_inner = 0xFF2DD4BF,
              .orb_outer = 0xFF070D16,
          },
          {
              .id = "amber",
              .display_name = "Noir Gold",
              .is_dark = true,
              .bg = 0xFF100D0B,
              .surface = 0xFF1A1612,
              .pill_bg = 0xFF241F1A,
              .border = 0x29F5B041,
              .text = 0xFFF9F4EC,
              .muted = 0xFFB9AA98,
              .accent = 0xFFF5B041,
              .dot = 0xFFF5B041,
              .orb_inner = 0xFFF5B041,
              .orb_outer = 0xFF100D0B,
          },
          {
              .id = "crimson",
              .display_name = "Velvet Rose",
              .is_dark = true,
              .bg = 0xFF110A0E,
              .surface = 0xFF1D1118,
              .pill_bg = 0xFF281822,
              .border = 0x2BF472B6,
              .text = 0xFFFDF2F8,
              .muted = 0xFFCE9FB6,
              .accent = 0xFFF472B6,
              .dot = 0xFFF472B6,
              .orb_inner = 0xFFF472B6,
              .orb_outer = 0xFF110A0E,
          },
      };
  return *kPalettes;
}

bool IsValidCinemaThemeId(std::string_view theme_id) {
  for (const auto& palette : GetAllThemePalettes()) {
    if (palette.id == theme_id) {
      return true;
    }
  }
  return false;
}

bool IsValidThemePreferenceId(std::string_view theme_id) {
  return theme_id == kSystemThemeId || IsValidCinemaThemeId(theme_id);
}

std::optional<std::string> NormalizeThemeId(std::string_view raw) {
  std::string lowered = TrimAndLower(raw);
  if (IsValidThemePreferenceId(lowered)) {
    return lowered;
  }
  return std::nullopt;
}

const CairnThemePalette& GetThemePalette(std::string_view theme_id,
                                         bool system_is_dark) {
  const auto& palettes = GetAllThemePalettes();
  std::string_view effective = theme_id;
  if (effective == kSystemThemeId) {
    effective = system_is_dark ? "dark" : "light";
  }
  for (const auto& palette : palettes) {
    if (palette.id == effective) {
      return palette;
    }
  }
  return palettes.front();  // "paper" (Sandstone)
}

std::optional<std::string> LoadThemePreference(
    const std::filesystem::path& profile_dir) {
  if (profile_dir.empty()) {
    return std::nullopt;
  }
  const std::filesystem::path config_path = profile_dir / kThemeConfigFilename;
  std::error_code ec;
  if (!std::filesystem::exists(config_path, ec) || ec) {
    return std::nullopt;
  }
  std::ifstream in(config_path, std::ios::binary);
  if (!in.is_open()) {
    return std::nullopt;
  }
  std::ostringstream buffer;
  buffer << in.rdbuf();
  if (!in.good() && !in.eof()) {
    return std::nullopt;
  }
  return ExtractJsonThemeField(buffer.str());
}

bool SaveThemePreference(const std::filesystem::path& profile_dir,
                         std::string_view theme_id,
                         bool is_off_the_record) {
  if (is_off_the_record || profile_dir.empty()) {
    return false;
  }
  const std::optional<std::string> normalized = NormalizeThemeId(theme_id);
  if (!normalized.has_value()) {
    return false;
  }

  std::error_code ec;
  std::filesystem::create_directories(profile_dir, ec);
  if (ec) {
    return false;
  }

  const std::filesystem::path config_path = profile_dir / kThemeConfigFilename;
  static std::atomic<uint64_t> temp_seq{0};
  const uint64_t seq = temp_seq.fetch_add(1, std::memory_order_relaxed);
  std::filesystem::path tmp_path = config_path;
  tmp_path += "." + std::to_string(CurrentProcessId()) + "." +
              std::to_string(seq) + ".tmp";

  {
    std::ofstream out(tmp_path, std::ios::binary | std::ios::trunc);
    if (!out.is_open()) {
      std::filesystem::remove(tmp_path, ec);
      return false;
    }
    const std::string payload =
        "{\"schema_version\":1,\"theme\":\"" + *normalized + "\"}\n";
    out.write(payload.data(), static_cast<std::streamsize>(payload.size()));
    out.flush();
    if (!out.good()) {
      out.close();
      std::filesystem::remove(tmp_path, ec);
      return false;
    }
  }

  std::filesystem::rename(tmp_path, config_path, ec);
  if (ec) {
    std::filesystem::remove(tmp_path, ec);
    return false;
  }
  return true;
}

std::string ResolveInitialThemeId(const std::filesystem::path& profile_dir) {
  const char* env_val = std::getenv("CAIRN_THEME");
  std::optional<std::string_view> env_override;
  if (env_val != nullptr) {
    env_override = std::string_view(env_val);
  }
  return ResolveInitialThemeIdForTesting(profile_dir, env_override);
}

std::string ResolveInitialThemeIdForTesting(
    const std::filesystem::path& profile_dir,
    std::optional<std::string_view> env_override) {
  if (env_override.has_value() && !env_override->empty()) {
    if (std::optional<std::string> normalized =
            NormalizeThemeId(*env_override)) {
      return *normalized;
    }
  }
  if (std::optional<std::string> saved = LoadThemePreference(profile_dir)) {
    return *saved;
  }
  return std::string(kDefaultThemeId);
}

namespace {

std::mutex& GetThemeCacheMutex() {
  static std::mutex* const kMutex = new std::mutex();
  return *kMutex;
}

std::unordered_map<std::string, std::string>& GetThemeCacheMap() {
  static auto* const kMap = new std::unordered_map<std::string, std::string>();
  return *kMap;
}

std::string NormalizeProfileKey(const std::filesystem::path& profile_dir) {
  if (profile_dir.empty()) {
    return std::string();
  }
  return profile_dir.lexically_normal().string();
}

}  // namespace

std::string GetActiveThemeId(const std::filesystem::path& profile_dir) {
  const std::string key = NormalizeProfileKey(profile_dir);
  std::lock_guard<std::mutex> lock(GetThemeCacheMutex());
  auto& cache = GetThemeCacheMap();
  if (auto it = cache.find(key); it != cache.end()) {
    return it->second;
  }
  std::string initial = ResolveInitialThemeId(profile_dir);
  cache.emplace(key, initial);
  return initial;
}

bool SetActiveThemeId(const std::filesystem::path& profile_dir,
                      std::string_view theme_id) {
  std::optional<std::string> normalized = NormalizeThemeId(theme_id);
  if (!normalized.has_value()) {
    return false;
  }
  const std::string key = NormalizeProfileKey(profile_dir);
  std::lock_guard<std::mutex> lock(GetThemeCacheMutex());
  GetThemeCacheMap()[key] = *normalized;
  return true;
}

void ResetActiveThemeCacheForTesting() {
  std::lock_guard<std::mutex> lock(GetThemeCacheMutex());
  GetThemeCacheMap().clear();
}

}  // namespace cairn
