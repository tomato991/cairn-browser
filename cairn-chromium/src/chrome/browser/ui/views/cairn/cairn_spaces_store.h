// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_SPACES_STORE_H_
#define CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_SPACES_STORE_H_

#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <utility>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace cairn {

struct SavedTabRecord {
  std::string id, url, title;
  bool pinned = false;
};

struct SpaceRecord {
  std::string id;
  std::string name;
  int color_id = 0;
  std::string tab_group_token;
  int last_active_index = 0;
  int created_order = 0;
  std::string group_guid, last_active_tab_id;
  std::vector<SavedTabRecord> tabs;
};

struct LiveTabGroupInfo {
  std::string tab_group_token;
  std::string name;
  int color_id = 0;
  bool is_active = false;
  int active_relative_index = 0;
  std::string group_guid = {};
};

// Pure C++20 persistence and reconciliation store for Cairn Spaces.
class CairnSpacesStore {
 public:
  enum class LoadStatus {
    kOk,
    kNotFound,
    kCorrupt,
    kUnsupportedVersion,
  };

  static constexpr int kSchemaVersion = 2, kMaxJsonDepth = 32;
  static constexpr size_t kMaxSpaces = 64, kMaxTabsPerSpace = 128,
      kMaxTotalTabs = 2048, kMaxUrlBytes = 2048, kMaxNameBytes = 128,
      kMaxTitleBytes = 256;

  uint64_t revision() const { return revision_; }
  uint64_t deletion_epoch() const { return deletion_epoch_; }
  bool is_read_only() const { return read_only_; }
  const SpaceRecord* FindByGroupGuid(std::string_view guid) const;
  bool SetSpaceTabs(std::string_view space_id, std::vector<SavedTabRecord> tabs,
                    std::string last_active_tab_id = {});
  bool PurgeAllBackupTabs(
      std::optional<uint64_t> min_deletion_epoch = std::nullopt);
  bool ValidateCaps() const;
  LoadStatus DeserializeFromJsonWithStatus(std::string_view json);

  explicit CairnSpacesStore(std::filesystem::path storage_path = {});
  ~CairnSpacesStore();

  CairnSpacesStore(const CairnSpacesStore&);
  CairnSpacesStore& operator=(const CairnSpacesStore&);
  CairnSpacesStore(CairnSpacesStore&&) noexcept;
  CairnSpacesStore& operator=(CairnSpacesStore&&) noexcept;

  const std::filesystem::path& storage_path() const { return storage_path_; }
  void set_storage_path(std::filesystem::path path) {
    storage_path_ = std::move(path);
  }

  const std::vector<SpaceRecord>& spaces() const { return spaces_; }
  const std::string& active_space_id() const { return active_space_id_; }
  bool import_dismissed() const { return import_dismissed_; }
  void set_import_dismissed(bool dismissed) {
    if (read_only_ || revision_ == UINT64_MAX || import_dismissed_ == dismissed)
      return;
    import_dismissed_ = dismissed;
    ++revision_;
  }

  const SpaceRecord* FindById(std::string_view id) const;
  const SpaceRecord* FindByTabGroupToken(std::string_view token) const;

  SpaceRecord CreateSpace(std::string name,
                          int color_id,
                          std::string tab_group_token = {});
  bool RenameSpace(std::string_view id, std::string new_name);
  bool DeleteSpace(std::string_view id);
  bool ActivateSpace(std::string_view id,
                     std::optional<int> last_active_index = std::nullopt);

  // Reconciles persisted Spaces 1:1 with live TabGroupModel entries.
  // When |preserve_on_empty| is true and |live_groups| is empty, existing
  // records are kept in memory (e.g. before async session restore finishes).
  void SyncWithLiveGroups(const std::vector<LiveTabGroupInfo>& live_groups,
                          bool preserve_on_empty = false,
                          bool preserve_unmatched = false);

  std::string SerializeToJson() const;
  bool DeserializeFromJson(std::string_view json);

  LoadStatus LoadWithStatus();
  bool Load();
  bool Save() const;

  static std::string EscapeJsonString(std::string_view input);

 private:
  void ResetState();
  std::string NextGeneratedId();
  int NextCreatedOrder();

  std::filesystem::path storage_path_;
  std::vector<SpaceRecord> spaces_;
  std::string active_space_id_;
  bool import_dismissed_ = false, read_only_ = false;
  uint64_t revision_ = 0, deletion_epoch_ = 0;
  uint64_t next_id_counter_ = 1;
  int next_order_counter_ = 1;
};

}  // namespace cairn

#endif  // CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_SPACES_STORE_H_
