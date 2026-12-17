// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#include "cairn_atomic_file.h"

#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#include <cstdlib>
#include <iostream>

#define CHECK(cond) do { if (!(cond)) { std::cerr << "FAIL:" << __LINE__ << ": " #cond "\n"; std::abort(); } } while (0)

namespace fs = std::filesystem;
using namespace cairn;

int main() {
  std::string path = "/tmp/cairn-atomic-XXXXXX";
  const char* tmp = mkdtemp(path.data());
  CHECK(tmp);
  const auto dir = fs::path(tmp) / "private";
  const auto file = dir / "state";
  const auto bak = BackupPathFor(file);
  const auto marker = PendingDeletePathFor(file);
  struct stat st {};
  CHECK(ReadSecureFile(file).status == AtomicReadStatus::kNotFound);
  CHECK(WriteFileAtomically(file, "old"));
  CHECK(stat(dir.c_str(), &st) == 0 && (st.st_mode & 0777) == 0700);
  CHECK(WriteFileAtomically(file, std::string_view("n\0w", 3)));
  CHECK(ReadSecureFile(file).content == std::string("n\0w", 3));
  CHECK(ReadSecureFile(bak).content == "old");
  for (const auto& p : {file, bak})
    CHECK(stat(p.c_str(), &st) == 0 && (st.st_mode & 0777) == 0600);
  CHECK(chmod(file.c_str(), 0644) == 0);
  CHECK(ReadSecureFile(file).status == AtomicReadStatus::kUnsafeFile);
  CHECK(chmod(file.c_str(), 0600) == 0);
  CHECK(chmod(dir.c_str(), 0755) == 0);
  CHECK(ReadSecureFile(file).status == AtomicReadStatus::kUnsafeFile);
  CHECK(chmod(dir.c_str(), 0700) == 0);
  CHECK(WriteFileAtomically(file, "a", {true, 1}));
  CHECK(ReadSecureFile(file).content == "a" && ReadSecureFile(bak).content == std::string("n\0w", 3));
  CHECK(WriteFileAtomically(file, std::string_view("n\0w", 3)));
  fs::create_symlink(file, dir / "alias");
  CHECK(!WriteFileAtomically(dir / "alias", "bad"));
  CHECK(ReadSecureFile(dir / "alias").status == AtomicReadStatus::kUnsafeFile);
  fs::remove(bak);
  fs::create_symlink(file, bak);
  CHECK(!WriteFileAtomically(file, "bad"));
  fs::remove(bak);
  CHECK(!WriteFileAtomically(file, "big", {true, 2}));
  CHECK(ReadSecureFile(file, 2).status == AtomicReadStatus::kTooLarge);
  CHECK(!WriteFileAtomically(file, std::string(kMaxStoreFileBytes + 1, 'x'),
                             {false, kMaxStoreFileBytes + 1}));
  CHECK(mkfifo((dir / "fifo").c_str(), 0600) == 0);
  CHECK(ReadSecureFile(dir / "fifo").status == AtomicReadStatus::kUnsafeFile);
  for (const auto& fault : {FaultInjector{true, false, false},
                            FaultInjector{false, true, false},
                            FaultInjector{false, false, true}}) {
    CHECK(!WriteFileAtomically(file, "bad", {}, &fault));
    CHECK(ReadSecureFile(file).content == std::string("n\0w", 3));
    for (const auto& e : fs::directory_iterator(dir))
      CHECK(!e.path().filename().string().starts_with(".cairn-tmp-"));
  }
  CHECK(ReadPendingDeletionEpoch(fs::path("")) == kInvalidDeletionEpoch);
  CHECK(ReadPendingDeletionEpoch(dir / "..") == kInvalidDeletionEpoch);
  CHECK(WriteFileAtomically(file, "dirty"));
  const int orphan = open((dir / ".cairn-tmp-999-orphan").c_str(), O_CREAT | O_WRONLY, 0600);
  CHECK(orphan >= 0 && close(orphan) == 0);
  CHECK(BeginDeletionEpoch(file, 42));
  CHECK(ReadPendingDeletionEpoch(file) == 42);
  CHECK(!BeginDeletionEpoch(file, 43));
  CHECK(!WriteFileAtomically(file, "stale"));
  CHECK(FinishDeletionEpoch(file, "clean"));
  CHECK(!fs::exists(bak) && !fs::exists(dir / ".cairn-tmp-999-orphan") && !ReadPendingDeletionEpoch(file));
  CHECK(ReadSecureFile(file).content == "clean");
  CHECK(WriteFileAtomically(marker, "not an epoch"));
  CHECK(ReadPendingDeletionEpoch(file) == kInvalidDeletionEpoch);
  CHECK(!FinishDeletionEpoch(file, "bad"));
  fs::remove_all(path);
  std::cout << "PASS\n";
}
