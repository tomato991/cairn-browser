// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/cairn/cairn_spaces_store.h"

#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <limits>
#include <string>
#include <string_view>
#include <vector>

namespace {

using cairn::CairnSpacesStore;
using cairn::LiveTabGroupInfo;
using cairn::SpaceRecord;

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

void ExpectIntEq(int actual, int expected, std::string_view name) {
  if (actual != expected) {
    std::cerr << "FAIL: " << name << "\n  expected: " << expected
              << "\n  actual:   " << actual << "\n";
    ++g_failures;
  }
}

struct ScopedTempDir {
  std::filesystem::path path;
  explicit ScopedTempDir(std::string_view suffix) {
    path = std::filesystem::temp_directory_path() /
           ("cairn_spaces_store_test_" + std::string(suffix));
    std::error_code ec;
    std::filesystem::remove_all(path, ec);
    std::filesystem::create_directories(path, ec);
  }
  ~ScopedTempDir() {
    std::error_code ec;
    std::filesystem::remove_all(path, ec);
  }
};

int CountTempFiles(const std::filesystem::path& dir) {
  int count = 0;
  std::error_code ec;
  for (const auto& entry : std::filesystem::directory_iterator(dir, ec)) {
    if (ec) {
      break;
    }
    const std::string name = entry.path().filename().string();
    if (name.size() >= 4 && name.compare(name.size() - 4, 4, ".tmp") == 0) {
      ++count;
    }
  }
  return count;
}

void TestCrudAndActivation() {
  CairnSpacesStore store;
  const SpaceRecord work = store.CreateSpace("Work", 1, "tok-work");
  const SpaceRecord personal = store.CreateSpace("", 4, "tok-personal");

  ExpectIntEq(static_cast<int>(store.spaces().size()), 2, "two spaces created");
  ExpectEq(store.active_space_id(), work.id, "first space active by default");
  ExpectEq(personal.name, "Space 2", "empty name defaults to Space N");
  ExpectIntEq(personal.created_order, 2, "created_order increments");

  ExpectTrue(store.RenameSpace(personal.id, "Personal"), "rename succeeds");
  ExpectTrue(!store.RenameSpace(personal.id, ""), "empty rename rejected");
  ExpectEq(store.FindByTabGroupToken("tok-personal")->name, "Personal",
           "lookup by token sees renamed title");

  ExpectTrue(store.ActivateSpace(personal.id, 3), "activate personal");
  ExpectEq(store.active_space_id(), personal.id, "active space updated");
  ExpectIntEq(store.FindById(personal.id)->last_active_index, 3,
              "last_active_index persisted");

  ExpectTrue(store.DeleteSpace(personal.id), "delete active space");
  ExpectEq(store.active_space_id(), work.id,
           "deleting active space falls back to remaining space");
  ExpectTrue(!store.DeleteSpace("nonexistent"), "delete missing returns false");
}

void TestJsonRoundtripAndUtf8Escaping() {
  CairnSpacesStore original;
  original.set_import_dismissed(true);
  const std::string tricky_name = "设计 · \"Dev\"\n\t\\Café\x07";
  const SpaceRecord s1 = original.CreateSpace(tricky_name, 6, "ABCD1234");
  original.CreateSpace("Research · αβγ", 2, "EF567890");
  original.ActivateSpace(s1.id, 5);

  const std::string json = original.SerializeToJson();
  CairnSpacesStore restored;
  ExpectTrue(restored.DeserializeFromJson(json), "deserialize roundtrip");
  ExpectTrue(restored.import_dismissed(), "import_dismissed preserved");
  ExpectEq(restored.active_space_id(), s1.id, "active_space_id preserved");
  ExpectIntEq(static_cast<int>(restored.spaces().size()), 2, "2 spaces");
  ExpectEq(restored.spaces()[0].name, tricky_name, "UTF-8 + control escape");
  ExpectEq(restored.spaces()[1].name, "Research · αβγ", "multi-byte UTF-8 roundtrip");
  ExpectIntEq(restored.spaces()[0].last_active_index, 5, "active tab idx");

  // Also verify \uXXXX and surrogate pair decoding (U+1D400 = "\xf0\x9d\x90\x80").
  const std::string unicode_json = R"({
    "version": 1,
    "active_space_id": "s1",
    "import_dismissed": false,
    "spaces": [
      {
        "id": "s1",
        "name": "\u4e2d\u6587 \ud835\udc00",
        "color_id": 3,
        "tab_group_token": "tok1",
        "last_active_index": 0,
        "created_order": 1
      }
    ]
  })";
  CairnSpacesStore unicode_store;
  ExpectTrue(unicode_store.DeserializeFromJson(unicode_json),
             "unicode escape parse");
  ExpectEq(unicode_store.spaces()[0].name, "中文 \xf0\x9d\x90\x80",
           "BMP + surrogate pair UTF-8 decoded");
}

void TestAtomicSaveLoadAndCorruptRecovery() {
  ScopedTempDir dir("io");
  const auto file_path = dir.path / "nested" / "cairn_spaces.json";

  CairnSpacesStore writer(file_path);
  ExpectTrue(writer.LoadWithStatus() == CairnSpacesStore::LoadStatus::kNotFound,
             "missing file returns kNotFound");

  const SpaceRecord s1 = writer.CreateSpace("Alpha", 1, "T1");
  writer.CreateSpace("Beta", 5, "T2");
  writer.ActivateSpace(s1.id, 2);
  ExpectTrue(writer.Save(), "atomic save succeeds");
  ExpectIntEq(CountTempFiles(file_path.parent_path()), 0,
              "no leftover unique tmp file after save");

  CairnSpacesStore reader(file_path);
  ExpectTrue(reader.Load(), "load saved file");
  ExpectIntEq(static_cast<int>(reader.spaces().size()), 2, "loaded 2 spaces");
  ExpectEq(reader.spaces()[0].name, "Alpha", "loaded Alpha");

  // Corrupt JSON cases: truncated, wrong type, int overflow, trailing garbage.
  for (std::string_view bad : {
           std::string_view("{\"version\": 1, \"spaces\": ["),
           std::string_view("{\"version\": \"bad\", \"spaces\": []}"),
           std::string_view("{\"version\": 999999999999999999999999, \"spaces\": []}"),
           std::string_view("{\"version\": 1, \"spaces\": []} trailing"),
           std::string_view(""),
       }) {
    {
      std::ofstream out(file_path, std::ios::binary | std::ios::trunc);
      out << bad;
    }
    ExpectTrue(reader.LoadWithStatus() == CairnSpacesStore::LoadStatus::kCorrupt,
               "corrupt JSON detected");
    ExpectIntEq(static_cast<int>(reader.spaces().size()), 0,
                "corrupt load resets to clean empty state");
  }

  // Store remains writable after corrupt recovery.
  reader.CreateSpace("Recovered", 0, "T3");
  ExpectTrue(reader.Save(), "save after corrupt recovery");
  ExpectTrue(reader.Load(), "reload after recovery");
  ExpectEq(reader.spaces()[0].name, "Recovered", "recovered space persisted");
}

void TestSyncWithLiveGroupsAndSessionRestoreFallback() {
  CairnSpacesStore store;
  const SpaceRecord s1 = store.CreateSpace("Docs", 2, "old-tok-1");
  store.ActivateSpace(s1.id, 4);
  store.CreateSpace("Ephemeral", 0, "old-tok-gone");

  // Reconcile a same-process exact token match
  // plus a brand new group with empty title.
  std::vector<LiveTabGroupInfo> live = {
      {"old-tok-1", "Docs", 2, false, 0},
      {"new-tok-2", "", 7, true, 2},
  };
  store.SyncWithLiveGroups(live);

  ExpectIntEq(static_cast<int>(store.spaces().size()), 2,
              "pruned deleted group and kept/added 2 live groups");
  ExpectEq(store.spaces()[0].id, s1.id,
           "same-process token preserved Space id");
  ExpectEq(store.spaces()[0].tab_group_token, "old-tok-1",
           "token updated on restore");
  ExpectIntEq(store.spaces()[0].last_active_index, 4,
              "last_active_index preserved across restore");
  ExpectEq(store.spaces()[1].name, "Space 3",
           "new group with empty name gets deterministic label");
  ExpectEq(store.active_space_id(), store.spaces()[1].id,
           "active_space_id synced to active live group");
  ExpectIntEq(store.spaces()[1].last_active_index, 2,
              "active relative index captured");
}

void TestMaxCreatedOrderNoSignedOverflow() {
  const std::string max_order_json = R"({
    "version": 1,
    "active_space_id": "s-max",
    "import_dismissed": false,
    "spaces": [
      {
        "id": "s-max",
        "name": "MaxOrder",
        "color_id": 1,
        "tab_group_token": "tok-max",
        "last_active_index": 0,
        "created_order": 2147483647
      }
    ]
  })";

  CairnSpacesStore store;
  ExpectTrue(store.DeserializeFromJson(max_order_json),
             "deserialize INT_MAX created_order");
  ExpectIntEq(store.spaces()[0].created_order, std::numeric_limits<int>::max(),
              "INT_MAX created_order preserved");

  const SpaceRecord created = store.CreateSpace("AfterMax", 2, "tok-after");
  ExpectIntEq(created.created_order, std::numeric_limits<int>::max(),
              "next created_order clamped at INT_MAX without signed overflow");

  std::vector<LiveTabGroupInfo> live = {
      {"tok-max", "MaxOrder", 1, false, 0},
      {"tok-after", "AfterMax", 2, false, 0},
      {"tok-sync", "SyncedAfterMax", 3, true, 0},
  };
  store.SyncWithLiveGroups(live);
  ExpectIntEq(static_cast<int>(store.spaces().size()), 3,
              "sync at INT_MAX succeeds without overflow");
  ExpectIntEq(store.spaces()[2].created_order, std::numeric_limits<int>::max(),
              "synced created_order clamped at INT_MAX");
}

void TestUniqueTempFileCleanupOnFailure() {
  ScopedTempDir dir("tmp_cleanup");
  const auto dir_collision_path = dir.path / "target_is_directory";
  std::error_code ec;
  std::filesystem::create_directories(dir_collision_path, ec);

  CairnSpacesStore writer(dir_collision_path);
  writer.CreateSpace("Blocked", 0, "tok-blocked");
  ExpectTrue(!writer.Save(), "save fails when target path is a directory");
  ExpectIntEq(CountTempFiles(dir.path), 0,
              "unique temp file removed after failed rename");
}

void TestPreserveOnEmptyAndSessionRestore() {
  ScopedTempDir dir("preserve_empty");
  const auto file_path = dir.path / "cairn_spaces.json";

  CairnSpacesStore initial(file_path);
  const SpaceRecord docs = initial.CreateSpace("Docs", 2, "old-tok-docs");
  initial.CreateSpace("Work", 3, "old-tok-work");
  initial.ActivateSpace(docs.id, 4);
  ExpectTrue(initial.Save(), "save initial spaces");

  CairnSpacesStore restored(file_path);
  ExpectTrue(restored.Load(), "load persisted spaces");

  // Simulate OnStoreLoaded before async SessionRestore populates TabGroupModel.
  restored.SyncWithLiveGroups({}, /*preserve_on_empty=*/true);
  ExpectIntEq(static_cast<int>(restored.spaces().size()), 2,
              "preserve_on_empty keeps persisted spaces before session restore");
  ExpectEq(restored.spaces()[0].id, docs.id,
           "preserved Space id before session restore");
  ExpectIntEq(restored.spaces()[0].last_active_index, 4,
              "preserved last_active_index before session restore");

  // SessionRestore delivers re-minted tokens matching (name, color_id).
  std::vector<LiveTabGroupInfo> live_after_restore = {
      {"new-tok-docs", "Docs", 2, false, 0},
      {"new-tok-work", "Work", 3, true, 1},
  };
  restored.SyncWithLiveGroups(live_after_restore, /*preserve_on_empty=*/false);
  ExpectIntEq(static_cast<int>(restored.spaces().size()), 2,
              "restored groups reconciled");
  ExpectTrue(restored.spaces()[0].id != docs.id, "no guessed identity");
  ExpectIntEq(restored.spaces()[0].last_active_index, 0, "new group state");
  ExpectEq(restored.spaces()[0].tab_group_token, "new-tok-docs",
           "Docs token updated after delayed session restore");

  // Explicit closure of all groups clears spaces when preserve_on_empty=false.
  restored.SyncWithLiveGroups({}, /*preserve_on_empty=*/false);
  ExpectIntEq(static_cast<int>(restored.spaces().size()), 0,
              "explicit empty sync clears spaces when preserve_on_empty=false");
}

}  // namespace

int main() {
  using Status = CairnSpacesStore::LoadStatus;
  ScopedTempDir v2("v2");
  CairnSpacesStore s(v2.path / "state.json");
  ExpectTrue(s.DeserializeFromJson(R"({"version":2,"revision":42,"deletion_epoch":7,"spaces":[{"id":"old","name":"same","group_guid":"g"},{"id":"other","name":"same"}]})"), "v2 read");
  ExpectTrue(s.SetSpaceTabs("old", {{"t", "https://example.org/", "Title", true}}, "t"), "tabs");
  s.SyncWithLiveGroups({{"tok","same",0,true,0,"g"}}, false, true);
  ExpectTrue(s.spaces().size() == 2 && s.FindByGroupGuid("g")->id == "old", "guid and preserve");
  s.SyncWithLiveGroups({{"tok","same",0,true,0,"g"},{"tok2","same",0,false,0,"g"}});
  ExpectTrue(s.spaces().size() == 2 && s.FindByGroupGuid("g")->tab_group_token == "tok", "duplicate GUID");
  ExpectTrue(s.Save() && s.Load() && s.revision() == 44 && s.deletion_epoch() == 7 &&
             s.FindById("old")->tabs.front().pinned, "v2 file round trip");
  // P0-3 heap-UAF regression: delete using string_view aliasing store internal id.
  {
    CairnSpacesStore del(v2.path / "del.json");
    del.CreateSpace("AlphaLongNameForHeapAlloc", 1, "t1");
    del.CreateSpace("Beta", 2, "t2");
    const uint64_t rev_before = del.revision();
    const uint64_t ep_before = del.deletion_epoch();
    ExpectTrue(del.DeleteSpace(del.spaces()[0].id), "delete aliased id");
    ExpectTrue(del.revision() == rev_before + 1 && del.deletion_epoch() == ep_before + 1,
               "delete bumps revision and deletion_epoch");
    ExpectTrue(del.PurgeAllBackupTabs(10) && del.deletion_epoch() == 10, "purge backup tabs");
  }
  // P1-2: malformed future version must return kCorrupt without locking read_only.
  {
    CairnSpacesStore bad_future;
    ExpectTrue(bad_future.DeserializeFromJsonWithStatus(R"({"version":3.5})") == Status::kCorrupt &&
               !bad_future.is_read_only(), "float future version is corrupt not read-only");
    ExpectTrue(bad_future.DeserializeFromJsonWithStatus(R"({"version":3,"version":1})") == Status::kCorrupt &&
               !bad_future.is_read_only(), "dup key future version is corrupt not read-only");
    ExpectTrue(bad_future.DeserializeFromJsonWithStatus(R"({"version":3} trailing)") == Status::kCorrupt &&
               !bad_future.is_read_only(), "trailing future version is corrupt not read-only");
    ExpectTrue(bad_future.DeserializeFromJson(R"({"version":2,"spaces":[{"id":"a","name":"A","group_guid":null,"last_active_tab_id":null}]})"),
               "v2 null guid and tab id accepted");
  }
  // P0-2: read_only lock blocks ActivateSpace and set_import_dismissed and resets state.
  {
    CairnSpacesStore ro;
    ro.CreateSpace("Pre", 0, "tok-pre");
    ExpectTrue(ro.DeserializeFromJsonWithStatus(R"({"version":99,"spaces":false})") == Status::kUnsupportedVersion,
               "valid future schema locks read_only");
    ExpectTrue(ro.is_read_only() && ro.spaces().empty(), "future schema resets state");
    ExpectTrue(!ro.ActivateSpace("space-1"), "read_only blocks ActivateSpace");
    ro.set_import_dismissed(true);
    ExpectTrue(!ro.import_dismissed(), "read_only blocks set_import_dismissed");
  }
  ExpectTrue(!s.SetSpaceTabs("old", std::vector<cairn::SavedTabRecord>(129)), "tab cap");
  for (int i = 0; i < 62; ++i) s.CreateSpace("Fill", 0);
  ExpectTrue(s.CreateSpace("Overflow", 0).id.empty() && s.spaces().size() == 64, "space cap");
  std::vector<cairn::SavedTabRecord> batch;
  for (int i = 0; i < 128; ++i) batch.push_back({std::to_string(i), "https://x", ""});
  for (int i = 0; i < 16; ++i)
    ExpectTrue(s.SetSpaceTabs(s.spaces()[i].id, batch), "fill total cap");
  ExpectTrue(!s.SetSpaceTabs(s.spaces()[16].id, batch), "total cap");
  ExpectTrue(s.DeserializeFromJsonWithStatus("{\"version\":2,\"spaces\":[],\"x\":" +
             std::string(33,'[') + "0" + std::string(33,']') + "}") == Status::kCorrupt, "depth");
  { std::ofstream out(s.storage_path()); out << R"({"spaces":false,"version":99})"; }
  ExpectTrue(!s.Load() && s.is_read_only() && !s.Save() &&
             s.LoadWithStatus() == Status::kUnsupportedVersion, "future load and save guard");
  TestCrudAndActivation();
  TestJsonRoundtripAndUtf8Escaping();
  TestAtomicSaveLoadAndCorruptRecovery();
  TestSyncWithLiveGroupsAndSessionRestoreFallback();
  TestMaxCreatedOrderNoSignedOverflow();
  TestUniqueTempFileCleanupOnFailure();
  TestPreserveOnEmptyAndSessionRestore();

  if (g_failures != 0) {
    std::cerr << g_failures << " test failure(s)\n";
    return EXIT_FAILURE;
  }
  std::cout << "ALL_SPACES_STORE_CASES_PASS\n";
  return EXIT_SUCCESS;
}
