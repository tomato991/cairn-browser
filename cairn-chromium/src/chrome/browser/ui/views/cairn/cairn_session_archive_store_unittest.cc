// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#include "chrome/browser/ui/views/cairn/cairn_session_archive_store.h"
#include "chrome/browser/ui/views/cairn/cairn_atomic_file.h"
#include <cstdlib>
#include <iostream>
#include <unistd.h>
using namespace cairn;
using Store = CairnSessionArchiveStore;
using L = Store::LoadStatus;
using S = SaveSnapshotResult;
#define CHECK(x) do { if (!(x)) { std::cerr << __LINE__ << ": " #x "\n"; std::abort(); } } while (false)
RawTabInput Tab(std::string path, std::string host = "chatgpt.com") {
  ParsedUrlInput u; u.scheme = "https"; u.host = host; u.path = path;
  return {u, "Private title"};
}
int main() {
  std::string scratch = "/tmp/cairn-pr96a-test-XXXXXX";
  CHECK(mkdtemp(scratch.data()));
  auto path = std::filesystem::path(scratch) / "cairn_sessions.json";
  const std::vector a{Tab("/c/abcdefgh")}, b{Tab("/c/ijklmnop")};
  const auto manual = [&](Store& s) { return s.AddManualSnapshot("Saved", "Space", a, 1); };
  Store s(path), limits;
  CHECK(s.LoadWithStatus() == L::kNotFound && !s.auto_archive_enabled());
  CHECK(s.AddAutoSnapshot("Space", a, 1) == S::kAutoDisabled);
  auto changed = a.front(); changed.url.query = {{"utm_source", "sanitized"}};
  auto forbidden = a.front(); forbidden.url.query = {{"token", "bad"}};
  const auto preview = s.PreviewTabs({a.front(), changed, forbidden}, SnapshotKind::kAuto);
  CHECK(preview.kept_count == 1 && preview.sanitized_count == 1 && preview.dropped_count == 1);
  CHECK(preview.tabs.front().title == "chatgpt.com #1");
  CHECK(preview.dropped_by_reason.at(static_cast<size_t>(UrlDropReason::kCredentialParamOrFragment)) == 1);
  for (int i = 0; i < 100; ++i) CHECK(manual(limits) == S::kOk);
  CHECK(manual(limits) == S::kManualCapExceeded && limits.snapshots().size() == 100);
  CHECK(s.AddManualSnapshot("Large", "Space", std::vector(129, a.front()), 1) == S::kTabCapExceeded);
  CHECK(s.SetAutoArchiveEnabled(true) && manual(s) == S::kOk);
  CHECK(s.AddAutoSnapshot("Space", {a.front(), b.front()}, 1) == S::kOk);
  CHECK(s.AddAutoSnapshot("Space", {a.front(), b.front()}, 2) == S::kDeduplicated);
  CHECK(s.AddAutoSnapshot("Space", {b.front(), a.front()}, 3) == S::kOk);
  for (unsigned i = 0; i < 25; ++i)
    CHECK(s.AddAutoSnapshot("Space", i % 2 ? a : b, 4+i) == S::kOk);
  CHECK(s.snapshots().size() == 21);
  CHECK(s.AddAutoSnapshot("Space", a, 14ULL*24*60*60*1000 + 100) == S::kOk);
  CHECK(s.snapshots().size() == 2 && s.Save() && s.Save());
  Store r(path);
  CHECK(r.LoadWithStatus() == L::kOk && r.snapshots().size() == 2 && r.auto_archive_enabled());
  const auto id = r.snapshots().front().id;
  const auto op = r.AllocateRestoreOperationId(); CHECK(!r.ExtractVerifiedRestoreUrls(id, op).empty());
  CHECK(r.ExtractVerifiedRestoreUrls(id, op).empty() && !r.ConsumeRestoreOperationId(op));
  CHECK(WriteFileAtomically(path, "{", {false}));
  CHECK(r.LoadWithStatus() == L::kOk && r.snapshots().size() == 2);
  CHECK(r.Save() && r.Save());
  CHECK(BeginDeletionEpoch(path, 21));
  CHECK(r.LoadWithStatus() == L::kOk && r.deletion_epoch() >= 21);
  for (const auto& snap : r.snapshots()) CHECK(snap.kind == SnapshotKind::kManual);
  CHECK(!ReadPendingDeletionEpoch(path) && !std::filesystem::exists(BackupPathFor(path)));
  CHECK(manual(r) == S::kOk && r.SetAutoArchiveEnabled(true));
  CHECK(r.AddAutoSnapshot("Space", a, 100) == S::kOk);
  CHECK(r.PurgeForHistoryClear(false) && !r.snapshots().empty());
  for (const auto& snap : r.snapshots()) CHECK(snap.kind == SnapshotKind::kManual);
  CHECK(r.PurgeForHistoryClear(true) && r.snapshots().empty());
  CHECK(s.Save() && s.Save());
  CHECK(WriteFileAtomically(path, R"({"future":)" + std::string(33, '[') + "0" + std::string(33, ']') + R"(,"version":99})", {false}));
  Store future(path);
  CHECK(future.LoadWithStatus() == L::kUnsupportedVersion && future.is_read_only());
  CHECK(!future.Save() && future.snapshots().empty() && manual(future) == S::kReadOnly);
  CHECK(std::filesystem::remove(BackupPathFor(path)));
  for (auto url : {"javascript:alert(1)", "file:///etc/passwd",
                   "https://chatgpt.com/c/abcdefgh?token=secret",
                   "https://user:pass@chatgpt.com/c/abcdefgh",
                   "https://chatgpt.com:8443/c/abcdefgh",
                   "https://chatgpt.com/c/abcdefgh#frag"}) {
    const std::string body = R"({"version":1,"revision":1,"deletion_epoch":0,"auto_archive_enabled":false,"snapshots":[{"id":"tampered","kind":"manual","name":"Saved","space_name":"Space","created_at_ms":1,"tabs":[{"title":"Tab","tier":1,"url":")" +
        std::string(url) + R"("}]}]})";
    CHECK(WriteFileAtomically(path, body, {false}));
    Store tampered(path); CHECK(tampered.LoadWithStatus() == L::kOk);
    CHECK(tampered.ExtractVerifiedRestoreUrls("tampered", tampered.AllocateRestoreOperationId()).empty());
  }
  // P0-1: corrupt main + future-schema .bak must lock read_only and return kUnsupportedVersion.
  {
    CHECK(WriteFileAtomically(BackupPathFor(path), R"({"version":99,"snapshots":[]})", {false}));
    CHECK(WriteFileAtomically(path, "{corrupt", {false}));
    Store fb(path);
    CHECK(fb.LoadWithStatus() == L::kUnsupportedVersion && fb.is_read_only());
    CHECK(fb.LoadWithStatus() == L::kUnsupportedVersion && !fb.Save());
    CHECK(!fb.SetAutoArchiveEnabled(true) && !fb.DeleteSnapshot("x") && !fb.PurgeForHistoryClear(true));
    std::error_code ec; std::filesystem::remove(BackupPathFor(path), ec);
  }
  // P1-4: crash mid-manual-purge (.all marker + pending epoch) purges manual snapshots on restart.
  {
    Store m(path);
    CHECK(WriteFileAtomically(path, R"({"version":1,"revision":1,"deletion_epoch":1,"auto_archive_enabled":false,"snapshots":[{"id":"m1","kind":"manual","name":"Saved","space_name":"Space","created_at_ms":1,"tabs":[{"url":"https://chatgpt.com/c/abcdefgh","title":"Tab","tier":1}]}]})", {false}));
    auto all_flag = PendingDeletePathFor(path); all_flag += ".all";
    CHECK(WriteFileAtomically(all_flag, "1", {false}));
    CHECK(BeginDeletionEpoch(path, 5));
    CHECK(m.LoadWithStatus() == L::kOk && m.snapshots().empty() && m.deletion_epoch() >= 5);
    CHECK(!std::filesystem::exists(all_flag));
  }
  // Adversarial JSON: duplicate keys and trailing garbage rejected as kCorrupt.
  {
    CHECK(WriteFileAtomically(path, R"({"version":1,"version":1,"revision":0,"deletion_epoch":0,"auto_archive_enabled":false,"snapshots":[]})", {false}));
    Store adv(path); CHECK(adv.LoadWithStatus() == L::kCorrupt);
    CHECK(WriteFileAtomically(path, R"({"version":1,"revision":0,"deletion_epoch":0,"auto_archive_enabled":false,"snapshots":[]} trailing)", {false}));
    CHECK(adv.LoadWithStatus() == L::kCorrupt);
  }
  std::filesystem::remove_all(scratch);
  std::cout << "PASS: archive persistence, policies, restore and deletion\n";
}
