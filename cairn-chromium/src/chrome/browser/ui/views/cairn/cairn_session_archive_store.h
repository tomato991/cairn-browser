// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#ifndef CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_SESSION_ARCHIVE_STORE_H_
#define CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_SESSION_ARCHIVE_STORE_H_
#include "chrome/browser/ui/views/cairn/cairn_url_sanitizer.h"
#include <array>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <filesystem>
#include <string>
#include <string_view>
#include <utility>
#include <vector>
namespace cairn {
enum class SnapshotKind { kManual, kAuto };
enum class SaveSnapshotResult { kOk, kReadOnly, kManualCapExceeded,
  kEmptyAfterSanitize, kTabCapExceeded, kAutoDisabled, kDeduplicated, kStorageCapExceeded };
struct RawTabInput { ParsedUrlInput url; std::string raw_title; };
struct ArchivedTab { std::string url, title; int tier = 0; };
struct ArchivedSnapshot {
  std::string id, name, space_name;
  SnapshotKind kind = SnapshotKind::kManual;
  uint64_t created_at_ms = 0;
  std::vector<ArchivedTab> tabs;
};
struct SnapshotPreview {
  std::vector<ArchivedTab> tabs;
  size_t kept_count = 0, sanitized_count = 0, dropped_count = 0;
  std::array<size_t, 12> dropped_by_reason{};
};
SnapshotPreview PreviewTabs(const std::vector<RawTabInput>&, SnapshotKind,
                            bool allow_homepage_fallback = false, bool save_titles = true);
// Single writer. Add/Delete/Set stage changes in memory; Save commits them.
class CairnSessionArchiveStore {
 public:
  using SaveSnapshotResult = cairn::SaveSnapshotResult;
  enum class LoadStatus { kOk, kNotFound, kCorrupt, kUnsupportedVersion };
  static constexpr unsigned kSchemaVersion = 1;
  static constexpr size_t kMaxManualSnapshots = 100, kMaxAutoSnapshots = 20, kMaxTabs = 128;
  static constexpr uint64_t kAutoTtlMs = 14ULL * 24 * 60 * 60 * 1000;
  explicit CairnSessionArchiveStore(std::filesystem::path p = {});
  ~CairnSessionArchiveStore();
  CairnSessionArchiveStore(const CairnSessionArchiveStore&);
  CairnSessionArchiveStore& operator=(const CairnSessionArchiveStore&);
  CairnSessionArchiveStore(CairnSessionArchiveStore&&) noexcept;
  CairnSessionArchiveStore& operator=(CairnSessionArchiveStore&&) noexcept;
  LoadStatus LoadWithStatus();
  bool Save();
  bool DeleteSnapshot(std::string_view); bool SetAutoArchiveEnabled(bool);
  bool PurgeForHistoryClear(bool include_manual);
  std::string SerializeToJson() const;
  SaveSnapshotResult AddManualSnapshot(std::string_view name, std::string_view space_name,
      const std::vector<RawTabInput>&, uint64_t now_ms, bool fallback = false, bool titles = true);
  SaveSnapshotResult AddAutoSnapshot(std::string_view space_name,
      const std::vector<RawTabInput>&, uint64_t now_ms);
  uint64_t AllocateRestoreOperationId();
  bool ConsumeRestoreOperationId(uint64_t);
  std::vector<std::string> ExtractVerifiedRestoreUrls(std::string_view id, uint64_t op);
  const auto& snapshots() const { return snapshots_; }
  uint64_t revision() const { return revision_; } uint64_t deletion_epoch() const { return deletion_epoch_; }
  bool auto_archive_enabled() const { return auto_archive_enabled_; }
  bool is_read_only() const { return read_only_; }
  static SnapshotPreview PreviewTabs(const std::vector<RawTabInput>& r, SnapshotKind k,
      bool h = false, bool t = true) { return cairn::PreviewTabs(r, k, h, t); }
 private:
  LoadStatus Parse(std::string_view);
  SaveSnapshotResult Add(ArchivedSnapshot, SnapshotPreview);
  std::filesystem::path path_;
  std::vector<ArchivedSnapshot> snapshots_;
  std::deque<uint64_t> operations_;
  uint64_t revision_ = 0, deletion_epoch_ = 0, last_op_ = 0;
  bool auto_archive_enabled_ = false, read_only_ = false, recovered_ = false, future_ = false;
};
}  // namespace cairn
#endif  // CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_SESSION_ARCHIVE_STORE_H_
