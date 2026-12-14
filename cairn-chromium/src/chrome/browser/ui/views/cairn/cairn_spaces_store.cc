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
#include <sstream>
#include <system_error>
#include <utility>

#if defined(_WIN32)
#include <process.h>
#else
#include <unistd.h>
#endif

namespace cairn {
namespace {

constexpr int kSchemaVersion = 1;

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
    while (pos_ < input_.size() &&
           std::isspace(static_cast<unsigned char>(input_[pos_]))) {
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

  bool SkipValue() {
    SkipWhitespace();
    if (pos_ >= input_.size()) {
      return false;
    }
    const char c = input_[pos_];
    if (c == '"') {
      std::string ignored;
      return ParseString(ignored);
    }
    if (c == '{') {
      ++pos_;
      if (Consume('}')) {
        return true;
      }
      while (true) {
        std::string key;
        if (!ParseString(key) || !Consume(':') || !SkipValue()) {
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
        if (!SkipValue()) {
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
      while (pos_ < input_.size() &&
             std::isdigit(static_cast<unsigned char>(input_[pos_]))) {
        ++pos_;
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

bool ParseSpaceObject(JsonParser& parser, SpaceRecord& record) {
  if (!parser.Consume('{')) {
    return false;
  }
  if (parser.Consume('}')) {
    return !record.id.empty();
  }
  while (true) {
    std::string key;
    if (!parser.ParseString(key) || !parser.Consume(':')) {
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
    } else if (key == "created_order") {
      if (!parser.ParseInt(record.created_order)) {
        return false;
      }
    } else {
      if (!parser.SkipValue()) {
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
  for (const auto& space : spaces_) {
    if (space.tab_group_token == token) {
      return &space;
    }
  }
  return nullptr;
}

SpaceRecord CairnSpacesStore::CreateSpace(std::string name,
                                          int color_id,
                                          std::string tab_group_token) {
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
  return record;
}

bool CairnSpacesStore::RenameSpace(std::string_view id, std::string new_name) {
  if (new_name.empty()) {
    return false;
  }
  for (auto& space : spaces_) {
    if (space.id == id) {
      space.name = std::move(new_name);
      return true;
    }
  }
  return false;
}

bool CairnSpacesStore::DeleteSpace(std::string_view id) {
  auto it = std::find_if(spaces_.begin(), spaces_.end(),
                         [id](const SpaceRecord& s) { return s.id == id; });
  if (it == spaces_.end()) {
    return false;
  }
  spaces_.erase(it);
  if (active_space_id_ == id) {
    active_space_id_ = spaces_.empty() ? std::string() : spaces_.front().id;
  }
  return true;
}

bool CairnSpacesStore::ActivateSpace(std::string_view id,
                                     std::optional<int> last_active_index) {
  for (auto& space : spaces_) {
    if (space.id == id) {
      active_space_id_ = space.id;
      if (last_active_index.has_value()) {
        space.last_active_index = std::max(0, *last_active_index);
      }
      return true;
    }
  }
  return false;
}

void CairnSpacesStore::SyncWithLiveGroups(
    const std::vector<LiveTabGroupInfo>& live_groups,
    bool preserve_on_empty) {
  if (live_groups.empty() && preserve_on_empty) {
    return;
  }
  std::vector<SpaceRecord> reconciled;
  reconciled.reserve(live_groups.size());
  std::vector<bool> used_existing(spaces_.size(), false);
  std::string next_active_id;

  auto claim_existing = [&](size_t idx, const LiveTabGroupInfo& live) {
    used_existing[idx] = true;
    SpaceRecord record = spaces_[idx];
    record.tab_group_token = live.tab_group_token;
    record.color_id = live.color_id;
    if (!live.name.empty()) {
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
    if (live.tab_group_token.empty()) {
      continue;
    }

    // 1. Exact TabGroupId token match.
    bool matched = false;
    for (size_t i = 0; i < spaces_.size(); ++i) {
      if (!used_existing[i] &&
          spaces_[i].tab_group_token == live.tab_group_token) {
        claim_existing(i, live);
        matched = true;
        break;
      }
    }
    if (matched) {
      continue;
    }

    // 2. Session-restore fallback: match an unused space by (name, color_id).
    for (size_t i = 0; i < spaces_.size(); ++i) {
      if (!used_existing[i] && !live.name.empty() &&
          spaces_[i].name == live.name &&
          spaces_[i].color_id == live.color_id) {
        claim_existing(i, live);
        matched = true;
        break;
      }
    }
    if (matched) {
      continue;
    }

    // 3. Brand new group in TabGroupModel.
    const int order = NextCreatedOrder();
    SpaceRecord created;
    created.id = NextGeneratedId();
    created.name = live.name.empty() ? ("Space " + std::to_string(order))
                                     : live.name;
    created.color_id = live.color_id;
    created.tab_group_token = live.tab_group_token;
    created.last_active_index =
        live.is_active ? std::max(0, live.active_relative_index) : 0;
    created.created_order = order;
    if (live.is_active) {
      next_active_id = created.id;
    }
    reconciled.push_back(std::move(created));
  }

  spaces_ = std::move(reconciled);
  if (!next_active_id.empty()) {
    active_space_id_ = next_active_id;
  } else if (!FindById(active_space_id_)) {
    active_space_id_ = spaces_.empty() ? std::string() : spaces_.front().id;
  }
}

std::string CairnSpacesStore::EscapeJsonString(std::string_view input) {
  static constexpr char kHex[] = "0123456789abcdef";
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
       << "      \"tab_group_token\": " << EscapeJsonString(s.tab_group_token)
       << ",\n"
       << "      \"last_active_index\": " << s.last_active_index << ",\n"
       << "      \"created_order\": " << s.created_order << "\n"
       << "    }";
  }
  if (!spaces_.empty()) {
    os << "\n  ";
  }
  os << "]\n}\n";
  return os.str();
}

bool CairnSpacesStore::DeserializeFromJson(std::string_view json) {
  JsonParser parser(json);
  if (!parser.Consume('{')) {
    ResetState();
    return false;
  }

  std::vector<SpaceRecord> parsed_spaces;
  std::string parsed_active_id;
  bool parsed_import_dismissed = false;
  bool seen_spaces = false;

  if (!parser.Consume('}')) {
    while (true) {
      std::string key;
      if (!parser.ParseString(key) || !parser.Consume(':')) {
        ResetState();
        return false;
      }
      if (key == "version") {
        int version = 0;
        if (!parser.ParseInt(version) || version <= 0) {
          ResetState();
          return false;
        }
      } else if (key == "active_space_id") {
        if (!parser.ParseString(parsed_active_id)) {
          ResetState();
          return false;
        }
      } else if (key == "import_dismissed") {
        if (!parser.ParseBool(parsed_import_dismissed)) {
          ResetState();
          return false;
        }
      } else if (key == "spaces") {
        seen_spaces = true;
        if (!parser.Consume('[')) {
          ResetState();
          return false;
        }
        if (!parser.Consume(']')) {
          while (true) {
            SpaceRecord record;
            if (!ParseSpaceObject(parser, record)) {
              ResetState();
              return false;
            }
            parsed_spaces.push_back(std::move(record));
            if (parser.Consume(']')) {
              break;
            }
            if (!parser.Consume(',')) {
              ResetState();
              return false;
            }
          }
        }
      } else {
        if (!parser.SkipValue()) {
          ResetState();
          return false;
        }
      }

      if (parser.Consume('}')) {
        break;
      }
      if (!parser.Consume(',')) {
        ResetState();
        return false;
      }
    }
  }

  parser.SkipWhitespace();
  if (!parser.AtEnd() || !seen_spaces) {
    ResetState();
    return false;
  }

  spaces_ = std::move(parsed_spaces);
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
  next_id_counter_ = static_cast<int>(spaces_.size()) + 1;
  return true;
}

CairnSpacesStore::LoadStatus CairnSpacesStore::LoadWithStatus() {
  if (storage_path_.empty()) {
    ResetState();
    return LoadStatus::kNotFound;
  }
  std::error_code ec;
  if (!std::filesystem::exists(storage_path_, ec) || ec) {
    ResetState();
    return LoadStatus::kNotFound;
  }
  std::ifstream in(storage_path_, std::ios::binary);
  if (!in.is_open()) {
    ResetState();
    return LoadStatus::kCorrupt;
  }
  std::ostringstream buffer;
  buffer << in.rdbuf();
  if (!in.good() && !in.eof()) {
    ResetState();
    return LoadStatus::kCorrupt;
  }
  if (!DeserializeFromJson(buffer.str())) {
    return LoadStatus::kCorrupt;
  }
  return LoadStatus::kOk;
}

bool CairnSpacesStore::Load() {
  return LoadWithStatus() == LoadStatus::kOk;
}

bool CairnSpacesStore::Save() const {
  if (storage_path_.empty()) {
    return false;
  }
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
    const std::string payload = SerializeToJson();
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
