// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/cairn/cairn_spaces_store.h"

#include <algorithm>
#include <atomic>
#include <cctype>
#include <charconv>
#include <cstdint>
#include <fstream>
#include <limits>
#include <memory>
#include <sstream>
#include <system_error>
#include <unordered_set>
#include <utility>

#if defined(_WIN32)
#include <process.h>
#else
#include <unistd.h>
#endif

namespace cairn {
namespace {

constexpr size_t kMaxFileBytes = 4 * 1024 * 1024;
constexpr size_t kMaxObjectKeys = 256;

unsigned long long CurrentProcessId() {
#if defined(_WIN32)
  return static_cast<unsigned long long>(_getpid());
#else
  return static_cast<unsigned long long>(getpid());
#endif
}

void AppendUtf8CodePoint(uint32_t cp, std::string& out) {
  if (cp <= 0x7F) {
    out.push_back(static_cast<char>(cp));
  } else if (cp <= 0x7FF) {
    out.push_back(static_cast<char>(0xC0 | (cp >> 6)));
    out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
  } else if (cp <= 0xFFFF) {
    out.push_back(static_cast<char>(0xE0 | (cp >> 12)));
    out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
    out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
  } else if (cp <= 0x10FFFF) {
    out.push_back(static_cast<char>(0xF0 | (cp >> 18)));
    out.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
    out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
    out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
  }
}

class JsonParser {
 public:
  explicit JsonParser(std::string_view input) : input_(input) {}

  void SkipWhitespace() {
    while (pos_ < input_.size()) {
      const char c = input_[pos_];
      if (c != ' ' && c != '\t' && c != '\n' && c != '\r') break;
      ++pos_;
    }
  }

  bool AtEnd() const { return pos_ >= input_.size(); }

  bool Consume(char ch) {
    SkipWhitespace();
    if (pos_ < input_.size() && input_[pos_] == ch) {
      ++pos_;
      return true;
    }
    return false;
  }

  bool Peek(char ch) {
    SkipWhitespace();
    return pos_ < input_.size() && input_[pos_] == ch;
  }

  bool ParseHex4(uint32_t& value) {
    if (pos_ + 4 > input_.size()) {
      return false;
    }
    value = 0;
    for (int i = 0; i < 4; ++i) {
      const char c = input_[pos_++];
      value <<= 4;
      if (c >= '0' && c <= '9') {
        value |= static_cast<uint32_t>(c - '0');
      } else if (c >= 'a' && c <= 'f') {
        value |= static_cast<uint32_t>(10 + c - 'a');
      } else if (c >= 'A' && c <= 'F') {
        value |= static_cast<uint32_t>(10 + c - 'A');
      } else {
        return false;
      }
    }
    return true;
  }

  bool ParseString(std::string& out) {
    SkipWhitespace();
    if (pos_ >= input_.size() || input_[pos_] != '"') {
      return false;
    }
    ++pos_;
    out.clear();
    while (pos_ < input_.size()) {
      const char c = input_[pos_++];
      if (c == '"') {
        return true;
      }
      if (static_cast<unsigned char>(c) < 0x20) {
        return false;
      }
      if (c != '\\') {
        out.push_back(c);
        continue;
      }
      if (pos_ >= input_.size()) {
        return false;
      }
      const char esc = input_[pos_++];
      switch (esc) {
        case '"':
        case '\\':
        case '/':
          out.push_back(esc);
          break;
        case 'b':
          out.push_back('\b');
          break;
        case 'f':
          out.push_back('\f');
          break;
        case 'n':
          out.push_back('\n');
          break;
        case 'r':
          out.push_back('\r');
          break;
        case 't':
          out.push_back('\t');
          break;
        case 'u': {
          uint32_t cp = 0;
          if (!ParseHex4(cp)) {
            return false;
          }
          if (cp >= 0xD800 && cp <= 0xDBFF) {
            if (pos_ + 2 > input_.size() || input_[pos_] != '\\' ||
                input_[pos_ + 1] != 'u') {
              return false;
            }
            pos_ += 2;
            uint32_t low = 0;
            if (!ParseHex4(low) || low < 0xDC00 || low > 0xDFFF) {
              return false;
            }
            cp = 0x10000 + (((cp - 0xD800) << 10) | (low - 0xDC00));
          } else if (cp >= 0xDC00 && cp <= 0xDFFF) {
            return false;
          }
          AppendUtf8CodePoint(cp, out);
          break;
        }
        default:
          return false;
      }
    }
    return false;
  }

  bool ParseInt(int& out) {
    SkipWhitespace();
    if (pos_ >= input_.size()) {
      return false;
    }
    const size_t start = pos_;
    if (input_[pos_] == '-') {
      ++pos_;
    }
    if (pos_ >= input_.size() ||
        !std::isdigit(static_cast<unsigned char>(input_[pos_]))) {
      return false;
    }
    if (input_[pos_] == '0') {
      ++pos_;
    } else {
      while (pos_ < input_.size() &&
             std::isdigit(static_cast<unsigned char>(input_[pos_]))) {
        ++pos_;
      }
    }
    if (pos_ < input_.size() &&
        (input_[pos_] == '.' || input_[pos_] == 'e' || input_[pos_] == 'E')) {
      return false;
    }
    std::string_view token = input_.substr(start, pos_ - start);
    if (token.empty()) {
      return false;
    }
    bool negative = false;
    size_t idx = 0;
    if (token[0] == '-') {
      negative = true;
      idx = 1;
    }
    if (idx >= token.size()) {
      return false;
    }
    int64_t acc = 0;
    const int64_t limit = negative
                              ? static_cast<int64_t>(std::numeric_limits<int>::max()) + 1
                              : static_cast<int64_t>(std::numeric_limits<int>::max());
    for (; idx < token.size(); ++idx) {
      const char ch = token[idx];
      if (ch < '0' || ch > '9') {
        return false;
      }
      acc = acc * 10 + (ch - '0');
      if (acc > limit) {
        return false;
      }
    }
    out = negative ? static_cast<int>(-acc) : static_cast<int>(acc);
    return true;
  }

  bool ParseBool(bool& out) {
    SkipWhitespace();
    if (input_.substr(pos_, 4) == "true") {
      pos_ += 4;
      out = true;
      return true;
    }
    if (input_.substr(pos_, 5) == "false") {
      pos_ += 5;
      out = false;
      return true;
    }
    return false;
  }

  bool ParseNull() {
    SkipWhitespace();
    if (input_.substr(pos_, 4) == "null") {
      pos_ += 4;
      return true;
    }
    return false;
  }

  bool ParseUint(uint64_t& out) {
    SkipWhitespace();
    const auto start = pos_;
    while (pos_ < input_.size() && input_[pos_] >= '0' && input_[pos_] <= '9')
      ++pos_;
    const auto token = input_.substr(start, pos_ - start);
    if (token.empty() || (token.size() > 1 && token.front() == '0')) return false;
    const auto end = std::to_address(token.end());
    const auto result = std::from_chars(token.data(), end, out);
    return result.ec == std::errc{} && result.ptr == end;
  }

  bool SkipValue(int depth) {
    SkipWhitespace();
    if (pos_ >= input_.size()) {
      return false;
    }
    const char c = input_[pos_];
    if ((c == '{' || c == '[') && depth > CairnSpacesStore::kMaxJsonDepth) return false;
    if (c == '"') {
      std::string ignored;
      return ParseString(ignored);
    }
    if (c == '{') {
      ++pos_;
      if (Consume('}')) {
        return true;
      }
      std::unordered_set<std::string> keys;
      while (true) {
        std::string key;
        if (!ParseString(key) || keys.size() >= kMaxObjectKeys ||
            !keys.insert(key).second || !Consume(':') ||
            !SkipValue(depth + 1)) {
          return false;
        }
        if (Consume('}')) {
          return true;
        }
        if (!Consume(',')) {
          return false;
        }
      }
    }
    if (c == '[') {
      ++pos_;
      if (Consume(']')) {
        return true;
      }
      while (true) {
        if (!SkipValue(depth + 1)) {
          return false;
        }
        if (Consume(']')) {
          return true;
        }
        if (!Consume(',')) {
          return false;
        }
      }
    }
    if (input_.substr(pos_, 4) == "true") {
      pos_ += 4;
      return true;
    }
    if (input_.substr(pos_, 5) == "false") {
      pos_ += 5;
      return true;
    }
    if (input_.substr(pos_, 4) == "null") {
      pos_ += 4;
      return true;
    }
    if (c == '-' || std::isdigit(static_cast<unsigned char>(c))) {
      if (input_[pos_] == '-') {
        ++pos_;
      }
      if (pos_ >= input_.size() ||
          !std::isdigit(static_cast<unsigned char>(input_[pos_]))) {
        return false;
      }
      if (input_[pos_] == '0') {
        ++pos_;
        if (pos_ < input_.size() &&
            std::isdigit(static_cast<unsigned char>(input_[pos_]))) {
          return false;
        }
      } else {
        while (pos_ < input_.size() &&
               std::isdigit(static_cast<unsigned char>(input_[pos_]))) {
          ++pos_;
        }
      }
      if (pos_ < input_.size() && input_[pos_] == '.') {
        ++pos_;
        if (pos_ >= input_.size() ||
            !std::isdigit(static_cast<unsigned char>(input_[pos_]))) {
          return false;
        }
        while (pos_ < input_.size() &&
               std::isdigit(static_cast<unsigned char>(input_[pos_]))) {
          ++pos_;
        }
      }
      if (pos_ < input_.size() &&
          (input_[pos_] == 'e' || input_[pos_] == 'E')) {
        ++pos_;
        if (pos_ < input_.size() &&
            (input_[pos_] == '+' || input_[pos_] == '-')) {
          ++pos_;
        }
        if (pos_ >= input_.size() ||
            !std::isdigit(static_cast<unsigned char>(input_[pos_]))) {
          return false;
        }
        while (pos_ < input_.size() &&
               std::isdigit(static_cast<unsigned char>(input_[pos_]))) {
          ++pos_;
        }
      }
      return true;
    }
    return false;
  }

 private:
  std::string_view input_;
  size_t pos_ = 0;
};

bool ParseTabs(JsonParser& parser, std::vector<SavedTabRecord>& tabs) {
  if (!parser.Consume('[')) return false;
  if (parser.Consume(']')) return true;
  do {
    if (tabs.size() >= CairnSpacesStore::kMaxTabsPerSpace || !parser.Consume('{'))
      return false;
    SavedTabRecord tab;
    std::unordered_set<std::string> keys;
    if (parser.Consume('}')) return false;
    do {
      std::string key;
      if (!parser.ParseString(key) || keys.size() >= kMaxObjectKeys ||
          !keys.insert(key).second || !parser.Consume(':'))
        return false;
      if (key == "pinned") {
        if (!parser.ParseBool(tab.pinned)) return false;
      } else if (key == "id" || key == "url" || key == "title") {
        if (!parser.ParseString(key == "id" ? tab.id : key == "url" ? tab.url : tab.title))
          return false;
      } else if (!parser.SkipValue(6)) return false;
      if (parser.Consume('}')) break;
      if (!parser.Peek(',')) return false;
    } while (parser.Consume(','));
    tabs.push_back(std::move(tab));
    if (parser.Consume(']')) return true;
  } while (parser.Consume(','));
  return false;
}

bool ParseSpaceObject(JsonParser& parser, SpaceRecord& record, uint64_t version) {
  if (!parser.Consume('{')) {
    return false;
  }
  if (parser.Consume('}')) {
    return !record.id.empty();
  }
  std::unordered_set<std::string> keys;
  while (true) {
    std::string key;
    if (!parser.ParseString(key) || keys.size() >= kMaxObjectKeys ||
        !keys.insert(key).second || !parser.Consume(':')) {
      return false;
    }
    if (key == "id") {
      if (!parser.ParseString(record.id)) {
        return false;
      }
    } else if (key == "name") {
      if (!parser.ParseString(record.name)) {
        return false;
      }
    } else if (key == "color_id") {
      if (!parser.ParseInt(record.color_id)) {
        return false;
      }
    } else if (key == "tab_group_token") {
      if (!parser.ParseString(record.tab_group_token)) {
        return false;
      }
    } else if (key == "last_active_index") {
      if (!parser.ParseInt(record.last_active_index)) {
        return false;
      }
      record.last_active_index = std::max(0, record.last_active_index);
    } else if (version >= 2 && (key == "group_guid" || key == "last_active_tab_id")) {
      std::string& dst =
          key == "group_guid" ? record.group_guid : record.last_active_tab_id;
      if (parser.ParseNull()) {
        dst.clear();
      } else if (!parser.ParseString(dst)) {
        return false;
      }
    } else if (version >= 2 && key == "tabs") {
      if (!ParseTabs(parser, record.tabs)) return false;
    } else if (key == "created_order") {
      if (!parser.ParseInt(record.created_order)) {
        return false;
      }
    } else {
      if (!parser.SkipValue(4)) {
        return false;
      }
    }
    if (parser.Consume('}')) {
      break;
    }
    if (!parser.Consume(',')) {
      return false;
    }
  }
  return !record.id.empty();
}

}  // namespace

CairnSpacesStore::CairnSpacesStore(std::filesystem::path storage_path)
    : storage_path_(std::move(storage_path)) {}

CairnSpacesStore::~CairnSpacesStore() = default;

CairnSpacesStore::CairnSpacesStore(const CairnSpacesStore&) = default;
CairnSpacesStore& CairnSpacesStore::operator=(const CairnSpacesStore&) = default;
CairnSpacesStore::CairnSpacesStore(CairnSpacesStore&&) noexcept = default;
CairnSpacesStore& CairnSpacesStore::operator=(CairnSpacesStore&&) noexcept = default;

const SpaceRecord* CairnSpacesStore::FindById(std::string_view id) const {
  for (const auto& space : spaces_) {
    if (space.id == id) {
      return &space;
    }
  }
  return nullptr;
}

const SpaceRecord* CairnSpacesStore::FindByTabGroupToken(
    std::string_view token) const {
  if (token.empty()) {
    return nullptr;
  }
  const SpaceRecord* match = nullptr;
  for (const auto& space : spaces_) {
    if (space.tab_group_token != token) {
      continue;
    }
    if (match) {
      return nullptr;
    }
    match = &space;
  }
  return match;
}

const SpaceRecord* CairnSpacesStore::FindByGroupGuid(std::string_view guid) const {
  const SpaceRecord* match = nullptr;
  if (!guid.empty()) for (const auto& space : spaces_) {
    if (space.group_guid != guid) continue;
    if (match) return nullptr;
    match = &space;
  }
  return match;
}

bool CairnSpacesStore::ValidateCaps() const {
  if (spaces_.size() > kMaxSpaces) return false;
  std::unordered_set<std::string> ids;
  size_t total = 0;
  for (const auto& space : spaces_) {
    total += space.tabs.size();
    if (total > kMaxTotalTabs || space.tabs.size() > kMaxTabsPerSpace ||
        space.id.empty() || space.id.size() > kMaxNameBytes ||
        !ids.insert(space.id).second || space.name.size() > kMaxNameBytes ||
        space.group_guid.size() > kMaxNameBytes) return false;
    std::unordered_set<std::string> tabs;
    for (const auto& tab : space.tabs) {
      if (tab.id.empty() || tab.id.size() > kMaxNameBytes || !tabs.insert(tab.id).second ||
          tab.url.empty() || tab.url.size() > kMaxUrlBytes || tab.title.size() > kMaxTitleBytes)
        return false;
    }
    if (!space.last_active_tab_id.empty() && !tabs.contains(space.last_active_tab_id))
      return false;
  }
  return true;
}

bool CairnSpacesStore::SetSpaceTabs(std::string_view id, std::vector<SavedTabRecord> tabs,
                                   std::string last_active_tab_id) {
  if (read_only_ || revision_ == UINT64_MAX || tabs.size() > kMaxTabsPerSpace)
    return false;
  for (auto& space : spaces_) {
    if (space.id != id) continue;
    space.tabs.swap(tabs); space.last_active_tab_id.swap(last_active_tab_id);
    if (ValidateCaps()) { ++revision_; return true; }
    space.tabs.swap(tabs); space.last_active_tab_id.swap(last_active_tab_id);
    return false;
  }
  return false;
}

bool CairnSpacesStore::PurgeAllBackupTabs(
    std::optional<uint64_t> min_deletion_epoch) {
  if (read_only_ || revision_ == UINT64_MAX || deletion_epoch_ == UINT64_MAX)
    return false;
  for (auto& space : spaces_) {
    space.tabs.clear();
    space.last_active_tab_id.clear();
  }
  ++deletion_epoch_;
  if (min_deletion_epoch.has_value() && *min_deletion_epoch > deletion_epoch_) {
    deletion_epoch_ = *min_deletion_epoch;
  }
  ++revision_;
  return true;
}

SpaceRecord CairnSpacesStore::CreateSpace(std::string name,
                                          int color_id,
                                          std::string tab_group_token) {
  if (read_only_ || revision_ == UINT64_MAX || spaces_.size() >= kMaxSpaces ||
      name.size() > kMaxNameBytes)
    return {};
  const int order = NextCreatedOrder();
  if (name.empty()) {
    name = "Space " + std::to_string(order);
  }
  SpaceRecord record;
  record.id = NextGeneratedId();
  record.name = std::move(name);
  record.color_id = color_id;
  record.tab_group_token = std::move(tab_group_token);
  record.last_active_index = 0;
  record.created_order = order;
  spaces_.push_back(record);
  if (active_space_id_.empty()) {
    active_space_id_ = record.id;
  }
  ++revision_;
  return record;
}

bool CairnSpacesStore::RenameSpace(std::string_view id, std::string new_name) {
  if (read_only_ || revision_ == UINT64_MAX || new_name.empty() ||
      new_name.size() > kMaxNameBytes) {
    return false;
  }
  for (auto& space : spaces_) {
    if (space.id == id) {
      space.name = std::move(new_name);
      ++revision_;
      return true;
    }
  }
  return false;
}

bool CairnSpacesStore::DeleteSpace(std::string_view id) {
  if (read_only_ || revision_ == UINT64_MAX || deletion_epoch_ == UINT64_MAX)
    return false;
  auto it = std::find_if(spaces_.begin(), spaces_.end(),
                         [id](const SpaceRecord& s) { return s.id == id; });
  if (it == spaces_.end()) {
    return false;
  }
  const bool was_active = (active_space_id_ == it->id);
  spaces_.erase(it);
  if (was_active) {
    active_space_id_ = spaces_.empty() ? std::string() : spaces_.front().id;
  }
  ++deletion_epoch_;
  ++revision_;
  return true;
}

bool CairnSpacesStore::ActivateSpace(std::string_view id,
                                     std::optional<int> last_active_index) {
  if (read_only_ || revision_ == UINT64_MAX) return false;
  for (auto& space : spaces_) {
    if (space.id == id) {
      active_space_id_ = space.id;
      if (last_active_index.has_value()) {
        space.last_active_index = std::max(0, *last_active_index);
      }
      ++revision_;
      return true;
    }
  }
  return false;
}

void CairnSpacesStore::SyncWithLiveGroups(
    const std::vector<LiveTabGroupInfo>& live_groups,
    bool preserve_on_empty, bool preserve_unmatched) {
  if (read_only_ || revision_ == UINT64_MAX) return;
  if (live_groups.empty() && preserve_on_empty) {
    return;
  }
  std::vector<SpaceRecord> reconciled;
  reconciled.reserve(std::min(live_groups.size(), kMaxSpaces));
  std::vector<bool> used_existing(spaces_.size(), false);
  std::string next_active_id;
  uint64_t staged_id_counter = next_id_counter_;
  int staged_order_counter = next_order_counter_;
  auto alloc_id = [&]() {
    while (true) {
      std::string candidate = "space-" + std::to_string(staged_id_counter++);
      const bool exists =
          FindById(candidate) != nullptr ||
          std::any_of(reconciled.begin(), reconciled.end(),
                      [&](const SpaceRecord& r) { return r.id == candidate; });
      if (!exists) return candidate;
    }
  };
  auto alloc_order = [&]() {
    const int cur = staged_order_counter;
    if (staged_order_counter < std::numeric_limits<int>::max()) {
      ++staged_order_counter;
    }
    return cur;
  };

  auto claim_existing = [&](size_t idx, const LiveTabGroupInfo& live) {
    used_existing[idx] = true;
    SpaceRecord record = spaces_[idx];
    record.tab_group_token = live.tab_group_token;
    if (!live.group_guid.empty()) record.group_guid = live.group_guid;
    record.color_id = live.color_id;
    if (!live.name.empty() && live.name.size() <= kMaxNameBytes) {
      record.name = live.name;
    } else if (record.name.empty()) {
      record.name = "Space " + std::to_string(record.created_order);
    }
    if (live.is_active) {
      record.last_active_index = std::max(0, live.active_relative_index);
      next_active_id = record.id;
    }
    reconciled.push_back(std::move(record));
  };

  for (const auto& live : live_groups) {
    if (live.tab_group_token.empty() && live.group_guid.empty()) continue;
    if (live.group_guid.size() > kMaxNameBytes || live.name.size() > kMaxNameBytes)
      return;
    const auto conflict = [&](const auto& group) {
      return (!live.group_guid.empty() && group.group_guid == live.group_guid) ||
             (!live.tab_group_token.empty() && group.tab_group_token == live.tab_group_token);
    };
    if (std::count_if(live_groups.begin(), live_groups.end(), conflict) > 1 ||
        std::count_if(spaces_.begin(), spaces_.end(), conflict) > 1) return;
    const SpaceRecord* match = FindByGroupGuid(live.group_guid);
    if (!match) {
      match = FindByTabGroupToken(live.tab_group_token);
      if (match && !match->group_guid.empty() && live.group_guid.empty() &&
          std::any_of(live_groups.begin(), live_groups.end(),
                      [&](const auto& g) { return g.group_guid == match->group_guid; }))
        return;
    }
    if (match) {
      if (!match->group_guid.empty() && !FindByGroupGuid(match->group_guid)) return;
      if (!match->group_guid.empty() && !live.group_guid.empty() &&
          match->group_guid != live.group_guid) return;
      const auto it = std::find_if(spaces_.begin(), spaces_.end(),
                                   [&](const auto& record) { return &record == match; });
      const size_t idx = static_cast<size_t>(it - spaces_.begin());
      if (used_existing[idx]) return;
      claim_existing(idx, live);
      continue;
    }
    if (reconciled.size() >= kMaxSpaces) return;
    const int order = alloc_order();
    SpaceRecord created;
    created.id = alloc_id();
    created.name = live.name.empty() ? ("Space " + std::to_string(order))
                                     : live.name;
    created.color_id = live.color_id;
    created.tab_group_token = live.tab_group_token;
    created.group_guid = live.group_guid;
    created.last_active_index =
        live.is_active ? std::max(0, live.active_relative_index) : 0;
    created.created_order = order;
    if (live.is_active) {
      next_active_id = created.id;
    }
    reconciled.push_back(std::move(created));
  }

  bool pruned_existing = false;
  if (preserve_unmatched) {
    for (size_t i = 0; i < spaces_.size(); ++i) {
      if (used_existing[i]) continue;
      if (reconciled.size() >= kMaxSpaces) return;
      reconciled.push_back(spaces_[i]);
      reconciled.back().tab_group_token.clear();
    }
  } else {
    for (size_t i = 0; i < used_existing.size(); ++i) {
      if (!used_existing[i]) {
        pruned_existing = true;
        break;
      }
    }
    if (pruned_existing && deletion_epoch_ == UINT64_MAX) return;
  }
  spaces_ = std::move(reconciled);
  next_id_counter_ = staged_id_counter;
  next_order_counter_ = staged_order_counter;
  if (!next_active_id.empty()) {
    active_space_id_ = next_active_id;
  } else if (!FindById(active_space_id_)) {
    active_space_id_ = spaces_.empty() ? std::string() : spaces_.front().id;
  }
  if (pruned_existing) {
    ++deletion_epoch_;
  }
  ++revision_;
}

std::string CairnSpacesStore::EscapeJsonString(std::string_view input) {
  static constexpr std::string_view kHex = "0123456789abcdef";
  std::string out;
  out.reserve(input.size() + 2);
  out.push_back('"');
  for (unsigned char c : input) {
    switch (c) {
      case '"':
        out += "\\\"";
        break;
      case '\\':
        out += "\\\\";
        break;
      case '\b':
        out += "\\b";
        break;
      case '\f':
        out += "\\f";
        break;
      case '\n':
        out += "\\n";
        break;
      case '\r':
        out += "\\r";
        break;
      case '\t':
        out += "\\t";
        break;
      default:
        if (c < 0x20) {
          out += "\\u00";
          out.push_back(kHex[(c >> 4) & 0xF]);
          out.push_back(kHex[c & 0xF]);
        } else {
          out.push_back(static_cast<char>(c));
        }
        break;
    }
  }
  out.push_back('"');
  return out;
}

std::string CairnSpacesStore::SerializeToJson() const {
  std::ostringstream os;
  os << "{\n"
     << "  \"version\": " << kSchemaVersion << ",\n"
     << "  \"revision\": " << revision_ << ",\n"
     << "  \"deletion_epoch\": " << deletion_epoch_ << ",\n"
     << "  \"active_space_id\": " << EscapeJsonString(active_space_id_)
     << ",\n"
     << "  \"import_dismissed\": " << (import_dismissed_ ? "true" : "false")
     << ",\n"
     << "  \"spaces\": [";
  for (size_t i = 0; i < spaces_.size(); ++i) {
    const auto& s = spaces_[i];
    if (i > 0) {
      os << ",";
    }
    os << "\n    {\n"
       << "      \"id\": " << EscapeJsonString(s.id) << ",\n"
       << "      \"name\": " << EscapeJsonString(s.name) << ",\n"
       << "      \"color_id\": " << s.color_id << ",\n"
       << "      \"group_guid\": " << EscapeJsonString(s.group_guid) << ",\n"
       << "      \"last_active_tab_id\": " << EscapeJsonString(s.last_active_tab_id) << ",\n"
       << "      \"last_active_index\": " << s.last_active_index << ",\n"
       << "      \"created_order\": " << s.created_order << ",\n"
       << "      \"tabs\": [";
    bool comma = false;
    for (const auto& tab : s.tabs) {
      if (comma) os << ',';
      comma = true;
      os << "{\"id\":" << EscapeJsonString(tab.id)
         << ",\"url\":" << EscapeJsonString(tab.url)
         << ",\"title\":" << EscapeJsonString(tab.title)
         << ",\"pinned\":" << (tab.pinned ? "true" : "false") << '}';
    }
    os << "]\n    }";
  }
  if (!spaces_.empty()) {
    os << "\n  ";
  }
  os << "]\n}\n";
  return os.str();
}

bool CairnSpacesStore::DeserializeFromJson(std::string_view json) {
  return DeserializeFromJsonWithStatus(json) == LoadStatus::kOk;
}

CairnSpacesStore::LoadStatus CairnSpacesStore::DeserializeFromJsonWithStatus(
    std::string_view json) {
  if (read_only_) return LoadStatus::kUnsupportedVersion;
  if (json.size() > kMaxFileBytes) { ResetState(); return LoadStatus::kCorrupt; }
  const auto corrupt = [this] { ResetState(); return LoadStatus::kCorrupt; };
  uint64_t version = 0, revision = 0, epoch = 0;
  JsonParser header(json);
  if (!header.Consume('{')) return corrupt();
  std::unordered_set<std::string> keys;
  if (!header.Consume('}')) {
    while (true) {
      std::string key;
      if (!header.ParseString(key) || keys.size() >= kMaxObjectKeys ||
          !keys.insert(key).second || !header.Consume(':'))
        return corrupt();
      if (key == "version") {
        if (!header.ParseUint(version) || !version) return corrupt();
      } else if (!header.SkipValue(2)) return corrupt();
      if (header.Consume('}')) break;
      if (!header.Consume(',')) return corrupt();
    }
  }
  header.SkipWhitespace();
  if (!header.AtEnd() || !version) return corrupt();
  if (version > kSchemaVersion) {
    ResetState();
    read_only_ = true;
    return LoadStatus::kUnsupportedVersion;
  }
  JsonParser parser(json);
  parser.Consume('{');

  std::vector<SpaceRecord> parsed_spaces;
  std::string parsed_active_id;
  bool parsed_import_dismissed = false;
  bool seen_spaces = false;
  size_t total_tabs = 0;

  if (!parser.Consume('}')) {
    while (true) {
      std::string key;
      if (!parser.ParseString(key) || !parser.Consume(':')) {
        return corrupt();
      }
      if (key == "version") {
        if (!parser.ParseUint(version)) return corrupt();
      } else if (version == 2 && (key == "revision" || key == "deletion_epoch")) {
        if (!parser.ParseUint(key == "revision" ? revision : epoch)) return corrupt();
      } else if (key == "active_space_id") {
        if (!parser.ParseString(parsed_active_id)) {
          return corrupt();
        }
      } else if (key == "import_dismissed") {
        if (!parser.ParseBool(parsed_import_dismissed)) {
          return corrupt();
        }
      } else if (key == "spaces") {
        seen_spaces = true;
        if (!parser.Consume('[')) {
          return corrupt();
        }
        if (!parser.Consume(']')) {
          while (true) {
            SpaceRecord record;
            if (!ParseSpaceObject(parser, record, version)) {
              return corrupt();
            }
            if (parsed_spaces.size() >= kMaxSpaces ||
                (total_tabs += record.tabs.size()) > kMaxTotalTabs) return corrupt();
            record.tab_group_token.clear();
            if (version == 1) {
              record.group_guid.clear(); record.last_active_tab_id.clear(); record.tabs.clear();
            }
            parsed_spaces.push_back(std::move(record));
            if (parser.Consume(']')) {
              break;
            }
            if (!parser.Consume(',')) {
              return corrupt();
            }
          }
        }
      } else {
        if (!parser.SkipValue(2)) {
          return corrupt();
        }
      }

      if (parser.Consume('}')) {
        break;
      }
      if (!parser.Consume(',')) {
        return corrupt();
      }
    }
  }

  parser.SkipWhitespace();
  if (!parser.AtEnd() || !seen_spaces) {
    return corrupt();
  }

  spaces_ = std::move(parsed_spaces);
  if (!ValidateCaps()) return corrupt();
  revision_ = revision; deletion_epoch_ = epoch;
  import_dismissed_ = parsed_import_dismissed;
  active_space_id_ = std::move(parsed_active_id);
  if (!FindById(active_space_id_)) {
    active_space_id_ = spaces_.empty() ? std::string() : spaces_.front().id;
  }

  int max_order = 0;
  for (const auto& s : spaces_) {
    max_order = std::max(max_order, s.created_order);
  }
  next_order_counter_ = max_order < std::numeric_limits<int>::max()
                            ? max_order + 1
                            : std::numeric_limits<int>::max();
  next_id_counter_ = static_cast<uint64_t>(spaces_.size()) + 1;
  return LoadStatus::kOk;
}

CairnSpacesStore::LoadStatus CairnSpacesStore::LoadWithStatus() {
  if (read_only_) return LoadStatus::kUnsupportedVersion;
  ResetState();
  if (storage_path_.empty()) return LoadStatus::kNotFound;
  std::error_code ec;
  const auto status = std::filesystem::symlink_status(storage_path_, ec);
  if (status.type() == std::filesystem::file_type::not_found) return LoadStatus::kNotFound;
  if (ec || !std::filesystem::is_regular_file(status)) return LoadStatus::kCorrupt;
  std::ifstream in(storage_path_, std::ios::binary);
  if (!in) return LoadStatus::kCorrupt;
  std::string data;
  std::string chunk(65536, '\0');
  while (true) {
    in.read(chunk.data(), static_cast<std::streamsize>(chunk.size()));
    const size_t got = static_cast<size_t>(in.gcount());
    if (got > 0) {
      if (data.size() + got > kMaxFileBytes) return LoadStatus::kCorrupt;
      data.append(chunk.data(), got);
    }
    if (in.eof()) break;
    if (in.bad() || in.fail()) return LoadStatus::kCorrupt;
  }
  return DeserializeFromJsonWithStatus(data);
}

bool CairnSpacesStore::Load() {
  return LoadWithStatus() == LoadStatus::kOk;
}

bool CairnSpacesStore::Save() const {
  if (storage_path_.empty() || read_only_ || !ValidateCaps()) {
    return false;
  }
  const std::string payload = SerializeToJson();
  if (payload.size() > kMaxFileBytes) return false;
  std::error_code ec;
  const auto parent = storage_path_.parent_path();
  if (!parent.empty()) {
    std::filesystem::create_directories(parent, ec);
    if (ec) {
      return false;
    }
  }

  static std::atomic<uint64_t> temp_seq{0};
  const uint64_t seq = temp_seq.fetch_add(1, std::memory_order_relaxed);
  std::filesystem::path tmp_path = storage_path_;
  tmp_path += "." + std::to_string(CurrentProcessId()) + "." +
              std::to_string(seq) + ".tmp";

  {
    std::ofstream out(tmp_path, std::ios::binary | std::ios::trunc);
    if (!out.is_open()) {
      std::filesystem::remove(tmp_path, ec);
      return false;
    }
    out.write(payload.data(), static_cast<std::streamsize>(payload.size()));
    out.flush();
    if (!out.good()) {
      out.close();
      std::filesystem::remove(tmp_path, ec);
      return false;
    }
  }

  std::filesystem::rename(tmp_path, storage_path_, ec);
  if (ec) {
    std::filesystem::remove(tmp_path, ec);
    return false;
  }
  return true;
}

void CairnSpacesStore::ResetState() {
  revision_ = deletion_epoch_ = 0;
  spaces_.clear();
  active_space_id_.clear();
  import_dismissed_ = false;
  next_id_counter_ = 1;
  next_order_counter_ = 1;
}

std::string CairnSpacesStore::NextGeneratedId() {
  while (true) {
    std::string candidate = "space-" + std::to_string(next_id_counter_++);
    if (!FindById(candidate)) {
      return candidate;
    }
  }
}

int CairnSpacesStore::NextCreatedOrder() {
  const int current = next_order_counter_;
  if (next_order_counter_ < std::numeric_limits<int>::max()) {
    ++next_order_counter_;
  }
  return current;
}

}  // namespace cairn
