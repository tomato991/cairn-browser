// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#include "chrome/browser/ui/views/cairn/cairn_session_archive_store.h"
#include "chrome/browser/ui/views/cairn/cairn_atomic_file.h"
#include <algorithm>
#include <charconv>
#include <cstddef>
#include <locale>
#include <memory>
#include <sstream>
#include <system_error>
#include <unordered_set>
#include <vector>
namespace cairn {
namespace {
using SV = std::string_view;
using R = SaveSnapshotResult;
using L = CairnSessionArchiveStore::LoadStatus;
constexpr auto kManual = SnapshotKind::kManual, kAuto = SnapshotKind::kAuto;
constexpr size_t kName = 128, kUrl = 2048;
std::string Quote(SV s) {
  static constexpr SV kHex = "0123456789abcdef";
  std::string out = "\"";
  for (unsigned char c : s) {
    if (c == '"' || c == '\\') { out += '\\'; out += static_cast<char>(c); }
    else if (c < 0x20) {
      out += "\\u00";
      out += kHex[(c >> 4) & 0xF];
      out += kHex[c & 0xF];
    } else { out += static_cast<char>(c); }
  }
  return out + '"'; }
std::filesystem::path PendingPurgeAllPathFor(const std::filesystem::path& p) {
  auto out = PendingDeletePathFor(p);
  out += ".all";
  return out;
}
bool Scalar(uint32_t cp) {
  return cp >= 32 && !(cp >= 127 && cp <= 159) && cp <= 0x10ffff &&
      !(cp >= 0xd800 && cp <= 0xdfff);
}
struct Json {
  SV s;
  unsigned depth = 0;
  void Ws() { while (!s.empty() && SV(" \t\r\n").find(s.front()) != SV::npos) s.remove_prefix(1); }
  bool Take(char c) { Ws(); if (s.empty() || s.front() != c) return false; s.remove_prefix(1); return true; }
  bool Lit(SV x) { Ws(); if (!s.starts_with(x)) return false; s.remove_prefix(x.size()); return true; }
  bool Bool(bool& b) { if (Lit("true")) return b = true; if (!Lit("false")) return false; b = false; return true; }
  bool Num(uint64_t& n, bool version = false) {
    Ws(); const auto token = s.substr(0, s.find_first_not_of("0123456789"));
    const auto len = token.size();
    if (!len || (len > 1 && token.front() == '0')) return false;
    const auto r = std::from_chars(token.data(), std::to_address(token.end()), n);
    if (r.ec != std::errc{}) { if (!version || r.ec != std::errc::result_out_of_range) return false; n = UINT64_MAX; }
    s.remove_prefix(len); return true; }
  bool Hex(uint32_t& n) {
    if (s.size() < 4) return false;
    const auto z = s.substr(0, 4);
    const auto end = std::to_address(z.end());
    auto r = std::from_chars(z.data(), end, n, 16);
    if (r.ec != std::errc{} || r.ptr != end) return false;
    s.remove_prefix(4); return true; }
  bool Str(std::string& out) {
    if (!Take('"')) return false;
    out.clear();
    while (!s.empty()) {
      const unsigned c = static_cast<unsigned char>(s.front()); s.remove_prefix(1);
      if (c == '"') return true;
      if (c == '\\') {
        if (s.empty()) return false;
        const char e = s.front(); s.remove_prefix(1);
        if (e == '"' || e == '\\' || e == '/') { out += e; continue; }
        uint32_t cp;
        if (e != 'u' || !Hex(cp)) return false;
        if (cp >= 0xd800 && cp <= 0xdbff) {
          uint32_t lo;
          if (!s.starts_with("\\u")) return false;
          s.remove_prefix(2);
          if (!Hex(lo) || lo < 0xdc00 || lo > 0xdfff) return false;
          cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
        }
        if (!Scalar(cp)) return false;
        const unsigned n = cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
        out += static_cast<char>(n == 1 ? cp : (0xffu << (8 - n)) | (cp >> (6 * (n - 1))));
        for (unsigned k = n - 1; k; --k) out += static_cast<char>(0x80 | ((cp >> (6 * (k - 1))) & 63));
      } else {
        const unsigned n = c < 128 ? 0 : c >= 0xc2 && c <= 0xdf ? 1 :
            c >= 0xe0 && c <= 0xef ? 2 : c >= 0xf0 && c <= 0xf4 ? 3 : 4;
        if (n == 4 || s.size() < n) return false;
        uint32_t cp = n ? c & (127u >> (n + 1)) : c;
        for (unsigned char b : s.substr(0, n)) {
          if ((b & 0xc0) != 0x80) return false;
          cp = (cp << 6) | (b & 63);
        }
        if (!Scalar(cp) || (n >= 2 && cp < (n == 2 ? 2048u : 65536u))) return false;
        out += static_cast<char>(c); out += s.substr(0, n); s.remove_prefix(n);
      }
    }
    return false;
  }
  template<class F> bool Seq(char a, char b, F f) {
    if (depth == 32 || !Take(a)) return false;
    ++depth;
    if (!Take(b)) {
      do { if (!f()) return false; if (Take(b)) break; if (!Take(',')) return false; } while (true);
    }
    --depth; return true; }
  template<class F> bool Obj(F f) {
    std::unordered_set<std::string> keys;
    return Seq('{', '}', [&] { std::string k; return Str(k) && keys.insert(k).second && Take(':') && f(k); });
  }
};
// Probe only the root version, without imposing this schema's depth/string rules.
uint64_t ProbeVersion(Json j) {
  if (!j.Take('{')) return 0;
  size_t depth = 1; uint64_t version = 0;
  while (!j.s.empty() && depth) {
    Json key{j.s}; const char c = j.s.front(); j.s.remove_prefix(1);
    if (c == '[' || c == '{') ++depth;
    else if (c == ']' || c == '}') --depth;
    else if (c == '"') {
      while (!j.s.empty() && j.s.front() != '"')
        j.s.remove_prefix(j.s.front() == '\\' && j.s.size() > 1 ? 2 : 1);
      if (j.s.empty()) break;
      j.s.remove_prefix(1);
      std::string k; uint64_t v = 0;
      if (depth == 1 && j.Take(':') && key.Str(k) && k == "version" && j.Num(v, true))
        version = std::max(version, v);
    }
  }
  return version;
}
bool ReadTab(Json& j, ArchivedTab& t) {
  size_t n = 0;
  return j.Obj([&](SV k) { ++n; uint64_t tier = 0;
    if (k == "tier") { if (!j.Num(tier) || tier < 1 || tier > 2) return false;
      t.tier = static_cast<int>(tier); return true; }
    if (k == "url") return j.Str(t.url) && !t.url.empty() && t.url.size() <= kUrl;
    return k == "title" && j.Str(t.title) && SanitizeTitle(t.title, kName) == t.title;
  }) && n == 3;
}
bool ReadSnapshot(Json& j, ArchivedSnapshot& s) {
  size_t n = 0;
  return j.Obj([&](SV k) { ++n; std::string kind;
    if (k == "id") return j.Str(s.id) && !s.id.empty() && s.id.size() <= 64;
    if (k == "kind") { if (!j.Str(kind) || (kind != "manual" && kind != "auto")) return false;
      s.kind = kind == "manual" ? kManual : kAuto; return true; }
    if (k == "name") return j.Str(s.name) && SanitizeTitle(s.name, kName) == s.name;
    if (k == "space_name") return j.Str(s.space_name) && SanitizeTitle(s.space_name, kName) == s.space_name;
    if (k == "created_at_ms") return j.Num(s.created_at_ms);
    return k == "tabs" && j.Seq('[', ']', [&] {
      return s.tabs.size() < CairnSessionArchiveStore::kMaxTabs && ReadTab(j, s.tabs.emplace_back()); });
  }) && n == 6 && !s.tabs.empty();
}
bool Verified(const ArchivedTab& t, SnapshotKind kind) {
  SV u = t.url;
  if (!u.starts_with("https://") || u.find('#') != SV::npos ||
      std::any_of(u.begin(), u.end(), [](unsigned char c) { return c <= 32 || c >= 127; })) return false;
  u.remove_prefix(8); const auto slash = u.find('/');
  if (slash == SV::npos || slash == 0) return false;
  ParsedUrlInput p; p.scheme = "https"; p.host = u.substr(0, slash); u.remove_prefix(slash);
  if (std::any_of(p.host.begin(), p.host.end(), [](unsigned char c) {
        return !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '.' || c == '-');
      })) return false;
  const auto query = u.find('?'); p.path = u.substr(0, query);
  if (query != SV::npos) {
    u.remove_prefix(query + 1);
    if (p.host != "console.cloud.google.com" || !u.starts_with("project=") ||
        u.find_first_of("?&=%", 8) != SV::npos) return false;
    p.query.push_back({"project", std::string(u.substr(8))});
  }
  const auto v = SanitizeUrlForPersistence(p, kind == kAuto ? PersistContext::kAutoArchive :
      PersistContext::kManualArchive, kind == kManual && p.path == "/");
  return v.action != UrlPolicyAction::kDrop && v.tier == t.tier && v.canonical_url == t.url;
}
}  // namespace
CairnSessionArchiveStore::CairnSessionArchiveStore(std::filesystem::path p)
    : path_(std::move(p)) {}
CairnSessionArchiveStore::~CairnSessionArchiveStore() = default;
CairnSessionArchiveStore::CairnSessionArchiveStore(
    const CairnSessionArchiveStore&) = default;
CairnSessionArchiveStore& CairnSessionArchiveStore::operator=(
    const CairnSessionArchiveStore&) = default;
CairnSessionArchiveStore::CairnSessionArchiveStore(
    CairnSessionArchiveStore&&) noexcept = default;
CairnSessionArchiveStore& CairnSessionArchiveStore::operator=(
    CairnSessionArchiveStore&&) noexcept = default;
SnapshotPreview PreviewTabs(const std::vector<RawTabInput>& raw, SnapshotKind kind, bool home, bool titles) {
  SnapshotPreview p;
  for (const auto& t : raw) {
    auto v = SanitizeUrlForPersistence(t.url, kind == kAuto ? PersistContext::kAutoArchive :
        PersistContext::kManualArchive, kind == kManual && home);
    if (v.action == UrlPolicyAction::kDrop) {
      ++p.dropped_count; const auto i = static_cast<size_t>(v.reason);
      if (i < p.dropped_by_reason.size()) ++p.dropped_by_reason[i];
      continue;
    }
    if (!SV(v.canonical_url).starts_with("https://")) {
      ++p.dropped_count; continue;
    }
    if (v.action == UrlPolicyAction::kKeep) ++p.kept_count; else ++p.sanitized_count;
    std::string title;
    if (kind == kManual && titles) {
      title = SanitizeTitle(t.raw_title, kName);
    } else {
      const SV tail = SV(v.canonical_url).substr(8);
      title = SanitizeTitle(
          std::string(tail.substr(0, tail.find('/'))) + " #" + std::to_string(p.tabs.size() + 1), kName);
    }
    p.tabs.push_back({std::move(v.canonical_url), std::move(title), v.tier});
  }
  return p; }
L CairnSessionArchiveStore::Parse(SV bytes) {
  uint64_t version = ProbeVersion(Json{bytes});
  if (version > kSchemaVersion) return L::kUnsupportedVersion;
  Json j{bytes}; size_t n = 0, manuals = 0, autos = 0;
  uint64_t rev = 0, epoch = 0; bool enabled = false;
  std::vector<ArchivedSnapshot> snaps; std::unordered_set<std::string> ids;
  if (!j.Obj([&](SV k) { ++n;
    if (k == "version") return j.Num(version) && version == kSchemaVersion;
    if (k == "revision") return j.Num(rev);
    if (k == "deletion_epoch") return j.Num(epoch);
    if (k == "auto_archive_enabled") return j.Bool(enabled);
    return k == "snapshots" && j.Seq('[', ']', [&] {
      auto& s = snaps.emplace_back();
      return ReadSnapshot(j,s) && ids.insert(s.id).second &&
          (s.kind == kManual ? ++manuals <= kMaxManualSnapshots : ++autos <= kMaxAutoSnapshots);
    });
  }) || n != 5) return L::kCorrupt;
  j.Ws(); if (!j.s.empty()) return L::kCorrupt;
  revision_ = rev; deletion_epoch_ = epoch; auto_archive_enabled_ = enabled; snapshots_ = std::move(snaps);
  return L::kOk; }
std::string CairnSessionArchiveStore::SerializeToJson() const {
  std::ostringstream o; o.imbue(std::locale::classic());
  o << "{\"version\":1,\"revision\":" << revision_ << ",\"deletion_epoch\":" << deletion_epoch_
    << ",\"auto_archive_enabled\":" << (auto_archive_enabled_ ? "true" : "false") << ",\"snapshots\":[";
  bool first = true;
  for (const auto& s : snapshots_) {
    o << (std::exchange(first,false) ? "" : ",") << "{\"id\":" << Quote(s.id)
      << ",\"kind\":\"" << (s.kind == kManual ? "manual" : "auto") << "\",\"name\":" << Quote(s.name)
      << ",\"space_name\":" << Quote(s.space_name) << ",\"created_at_ms\":" << s.created_at_ms << ",\"tabs\":[";
    bool head = true;
    for (const auto& t : s.tabs) o << (std::exchange(head,false) ? "" : ",") << "{\"url\":"
        << Quote(t.url) << ",\"title\":" << Quote(t.title) << ",\"tier\":" << t.tier << '}';
    o << "]}";
  }
  return o.str() + "]}"; }
L CairnSessionArchiveStore::LoadWithStatus() {
  if (future_) return L::kUnsupportedVersion;
  read_only_ = false; snapshots_.clear(); operations_.clear(); revision_ = deletion_epoch_ = 0;
  auto_archive_enabled_ = recovered_ = false; if (path_.empty()) return L::kNotFound;
  const auto pending = ReadPendingDeletionEpoch(path_); const auto main = ReadSecureFile(path_);
  using A = AtomicReadStatus;
  const auto state = main.status == A::kOk ? Parse(main.content) :
      main.status == A::kNotFound ? L::kNotFound : L::kCorrupt;
  if (state == L::kUnsupportedVersion) { future_ = read_only_ = true; return state; }
  if (pending) {
    // Retain the marker if the main version cannot be checked; do not replace an unreadable file.
    if (main.status != A::kOk && main.status != A::kNotFound) { read_only_ = true; return L::kCorrupt; }
    const auto all_flag_path = PendingPurgeAllPathFor(path_);
    const auto all_flag = ReadSecureFile(all_flag_path, 64);
    const bool purge_all = (all_flag.status == A::kOk);
    if (state == L::kCorrupt) {
      std::error_code ec;
      std::filesystem::remove(BackupPathFor(path_), ec);
      snapshots_.clear(); revision_ = deletion_epoch_ = 0; auto_archive_enabled_ = false;
      read_only_ = true; return L::kCorrupt;
    }
    std::erase_if(snapshots_, [purge_all](const auto& s) { return purge_all || s.kind == kAuto; });
    deletion_epoch_ = *pending == kInvalidDeletionEpoch ?
        deletion_epoch_ + (deletion_epoch_ != UINT64_MAX) : std::max(deletion_epoch_, *pending);
    revision_ += revision_ != UINT64_MAX;
    const std::string payload = SerializeToJson();
    if (payload.size() > kMaxStoreFileBytes ||
        (*pending == kInvalidDeletionEpoch && (deletion_epoch_ == kInvalidDeletionEpoch ||
         !WriteFileAtomically(PendingDeletePathFor(path_), std::to_string(deletion_epoch_), {false}))) ||
        !FinishDeletionEpoch(path_, payload)) {
      snapshots_.clear(); revision_ = deletion_epoch_ = 0; auto_archive_enabled_ = false;
      read_only_ = true; return L::kCorrupt;
    }
    std::error_code ec;
    std::filesystem::remove(all_flag_path, ec);
    return L::kOk;
  }
  if (state != L::kCorrupt) return state;
  if (main.status != A::kOk) { read_only_ = true; return L::kCorrupt; }
  const auto bak = ReadSecureFile(BackupPathFor(path_));
  if (bak.status == A::kOk) {
    const auto bak_state = Parse(bak.content);
    if (bak_state == L::kUnsupportedVersion) {
      future_ = read_only_ = true; return L::kUnsupportedVersion;
    }
    if (bak_state == L::kOk) {
      recovered_ = true; return L::kOk;
    }
  }
  return L::kCorrupt;
}
bool CairnSessionArchiveStore::Save() {
  if (read_only_ || path_.empty()) return false;
  const std::string payload = SerializeToJson();
  if (payload.size() > kMaxStoreFileBytes ||
      !WriteFileAtomically(path_, payload, {!recovered_})) return false;
  recovered_ = false; return true; }
R CairnSessionArchiveStore::Add(ArchivedSnapshot s, SnapshotPreview p) {
  if (p.tabs.empty() && s.kind != kAuto) return R::kEmptyAfterSanitize;
  if (revision_ == UINT64_MAX) return R::kStorageCapExceeded;
  auto original = snapshots_;
  const auto oldest = [](const auto& a, const auto& b) { return a.created_at_ms < b.created_at_ms; };
  if (s.kind == kAuto) {
    const auto removed = std::erase_if(snapshots_, [&](const auto& x) { return x.kind == kAuto &&
        s.created_at_ms >= x.created_at_ms && s.created_at_ms - x.created_at_ms > kAutoTtlMs; });
    if (p.tabs.empty()) { revision_ += removed != 0; return R::kEmptyAfterSanitize; }
    auto last = snapshots_.end(); auto first = last; size_t count = 0;
    for (auto it = snapshots_.begin(); it != snapshots_.end(); ++it) if (it->kind == kAuto) {
      ++count; if (first == snapshots_.end() || oldest(*it,*first)) first = it;
      if (last == snapshots_.end() || !oldest(*it,*last)) last = it;
    }
    if (last != snapshots_.end() && std::equal(last->tabs.begin(), last->tabs.end(),
        p.tabs.begin(), p.tabs.end(), [](const auto& a, const auto& b) { return a.url == b.url; })) {
      if (snapshots_.size() != original.size()) ++revision_;
      return R::kDeduplicated;
    }
    if (count >= kMaxAutoSnapshots) snapshots_.erase(first);
  }
  if (p.tabs.size() > kMaxTabs) { snapshots_ = std::move(original); return R::kTabCapExceeded; }
  s.id = "snapshot-" + std::to_string(revision_ + 1);
  while (std::any_of(snapshots_.begin(), snapshots_.end(), [&](const auto& x) { return x.id == s.id; })) s.id += '-';
  s.tabs = std::move(p.tabs); snapshots_.push_back(std::move(s)); ++revision_;
  if (snapshots_.back().id.size() > 64 || SerializeToJson().size() > kMaxStoreFileBytes) {
    snapshots_ = std::move(original); --revision_; return R::kStorageCapExceeded;
  }
  return R::kOk; }
R CairnSessionArchiveStore::AddManualSnapshot(SV name, SV space, const std::vector<RawTabInput>& r,
                                             uint64_t ms, bool home, bool titles) {
  if (read_only_) return R::kReadOnly;
  if (std::count_if(snapshots_.begin(), snapshots_.end(), [](const auto& s) { return s.kind == kManual; }) >=
      static_cast<std::ptrdiff_t>(kMaxManualSnapshots)) return R::kManualCapExceeded;
  return Add({{}, SanitizeTitle(name,kName), SanitizeTitle(space,kName), kManual, ms, {}}, PreviewTabs(r,kManual,home,titles));
}
R CairnSessionArchiveStore::AddAutoSnapshot(SV space, const std::vector<RawTabInput>& r, uint64_t ms) {
  if (read_only_) return R::kReadOnly;
  if (!auto_archive_enabled_) return R::kAutoDisabled;
  return Add({{}, {}, SanitizeTitle(space,kName), kAuto, ms, {}}, PreviewTabs(r,kAuto));
}
bool CairnSessionArchiveStore::DeleteSnapshot(SV id) {
  if (read_only_ || revision_ == UINT64_MAX) return false;
  const auto it = std::find_if(snapshots_.begin(), snapshots_.end(), [&](const auto& s) { return s.id == id; });
  if (it == snapshots_.end()) return false;
  snapshots_.erase(it); ++revision_; return true; }
bool CairnSessionArchiveStore::SetAutoArchiveEnabled(bool on) {
  if (read_only_ || revision_ == UINT64_MAX) return false;
  const bool prev = auto_archive_enabled_;
  auto_archive_enabled_ = on; ++revision_;
  if (SerializeToJson().size() > kMaxStoreFileBytes) {
    auto_archive_enabled_ = prev; --revision_; return false;
  }
  return true; }
bool CairnSessionArchiveStore::PurgeForHistoryClear(bool all) {
  if (read_only_ || deletion_epoch_ >= UINT64_MAX - 1 || revision_ == UINT64_MAX) return false;
  if (!path_.empty()) {
    if (all && !WriteFileAtomically(PendingPurgeAllPathFor(path_), "1", {false})) {
      read_only_ = true; return false;
    }
    if (!BeginDeletionEpoch(path_, deletion_epoch_ + 1)) { read_only_ = true; return false; }
  }
  ++deletion_epoch_; ++revision_; operations_.clear();
  std::erase_if(snapshots_, [=](const auto& s) { return all || s.kind == kAuto; });
  if (!path_.empty()) {
    const std::string payload = SerializeToJson();
    if (payload.size() > kMaxStoreFileBytes || !FinishDeletionEpoch(path_, payload)) {
      read_only_ = true; return false;
    }
    std::error_code ec;
    std::filesystem::remove(PendingPurgeAllPathFor(path_), ec);
  }
  recovered_ = false; return true; }
uint64_t CairnSessionArchiveStore::AllocateRestoreOperationId() {
  if (read_only_ || last_op_ == UINT64_MAX) return 0;
  if (operations_.size() == 256) operations_.pop_front();
  operations_.push_back(++last_op_); return last_op_; }
bool CairnSessionArchiveStore::ConsumeRestoreOperationId(uint64_t id) {
  if (read_only_) return false;
  const auto it = std::find(operations_.begin(), operations_.end(), id);
  if (it == operations_.end()) return false;
  operations_.erase(it); return true; }
std::vector<std::string> CairnSessionArchiveStore::ExtractVerifiedRestoreUrls(SV id, uint64_t op) {
  if (!ConsumeRestoreOperationId(op)) return {};
  const auto it = std::find_if(snapshots_.begin(), snapshots_.end(), [&](const auto& s) { return s.id == id; });
  std::vector<std::string> urls; if (it == snapshots_.end()) return urls;
  for (const auto& t : it->tabs) { if (!Verified(t,it->kind)) return {}; urls.push_back(t.url); }
  return urls; }
}  // namespace cairn
