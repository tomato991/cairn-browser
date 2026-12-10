// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/cairn/cairn_spaces_store.h"

#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <iostream>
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
  ExpectTrue(!std::filesystem::exists(file_path.string() + ".tmp"),
             "no leftover tmp file");

  CairnSpacesStore reader(file_path);
  ExpectTrue(reader.Load(), "load saved file");
  ExpectIntEq(static_cast<int>(reader.spaces().size()), 2, "loaded 2 spaces");
  ExpectEq(reader.spaces()[0].name, "Alpha", "loaded Alpha");

  // Corrupt JSON cases: truncated, wrong type, int overflow, trailing garbage.
  for (std::string_view bad : {
           std::string_view("{\"version\": 1, \"spaces\": ["),
           std::string_view("{\"version\": \"bad\", \"spaces\": []}"),
           std::string_view("{\"version\": 9999999999999999, \"spaces\": []}"),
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

  // Simulate session restore re-minting token for "Docs" (same name+color)
  // plus a brand new group with empty title.
  std::vector<LiveTabGroupInfo> live = {
      {"new-tok-1", "Docs", 2, false, 0},
      {"new-tok-2", "", 7, true, 2},
  };
  store.SyncWithLiveGroups(live);

  ExpectIntEq(static_cast<int>(store.spaces().size()), 2,
              "pruned deleted group and kept/added 2 live groups");
  ExpectEq(store.spaces()[0].id, s1.id,
           "session restore preserved Space id via (name, color) fallback");
  ExpectEq(store.spaces()[0].tab_group_token, "new-tok-1",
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

}  // namespace

int main() {
  TestCrudAndActivation();
  TestJsonRoundtripAndUtf8Escaping();
  TestAtomicSaveLoadAndCorruptRecovery();
  TestSyncWithLiveGroupsAndSessionRestoreFallback();

  if (g_failures != 0) {
    std::cerr << g_failures << " test failure(s)\n";
    return EXIT_FAILURE;
  }
  std::cout << "ALL_SPACES_STORE_CASES_PASS\n";
  return EXIT_SUCCESS;
}
