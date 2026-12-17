// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#include "cairn_atomic_file.h"

#include <dirent.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

#include <algorithm>
#include <array>
#include <atomic>
#include <cerrno>
#include <charconv>
#include <cstdio>
#include <random>
#include <utility>
namespace cairn {
namespace {
using Status = AtomicReadStatus;
using Path = std::filesystem::path;

class Fd {
 public:
  explicit Fd(int fd) : fd_(fd) {}
  ~Fd() { if (fd_ >= 0) close(fd_); }
  Fd(const Fd&) = delete;
  Fd& operator=(const Fd&) = delete;
  int get() const { return fd_; }
  bool Close() {
    const int fd = fd_;
    fd_ = -1;
    return close(fd) == 0;
  }

 private:
  int fd_;
};

template <typename Fn>
auto RetryEintr(Fn&& fn) {
  decltype(fn()) rc;
  do { rc = fn(); } while (rc < 0 && errno == EINTR);
  return rc;
}

bool Sync(int fd);
bool SyncFile(int fd);
int OpenParent(const Path& path, bool create) {
  const auto& raw = path.native();
  const auto leaf = path.filename();
  if (raw.find(char{0}) != std::string::npos || leaf.empty() ||
      leaf.native().starts_with(".cairn-tmp-") ||
      std::any_of(path.begin(), path.end(), [](const auto& part) { return part == "." || part == ".."; })) {
    errno = EINVAL;
    return -1;
  }
  const Path parent = path.has_parent_path() ? path.parent_path() : Path(".");
  constexpr int flags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
  int fd = RetryEintr([&] { return open(parent.c_str(), flags); });
  bool created = false;
  if (fd < 0 && errno == ENOENT && create) {
    created = mkdir(parent.c_str(), 0700) == 0;
    if (created || errno == EEXIST)
      fd = RetryEintr([&] { return open(parent.c_str(), flags); });
  }
  if (fd < 0) return -1;
  struct stat st {};
  if (fstat(fd, &st) != 0) {
    const int err = errno;
    close(fd);
    errno = err;
    return -1;
  }
  if (st.st_uid != geteuid() || (st.st_mode & 07077) != 0) {
    close(fd);
    errno = EPERM;
    return -1;
  }
  if (created) {
    const Fd up(RetryEintr([&] { return openat(fd, "..", flags); }));
    if (up.get() < 0 || !SyncFile(up.get())) { close(fd); return -1; }
  }
  return fd;
}

Status Inspect(int dir, const Path& leaf) {
  struct stat st {};
  if (fstatat(dir, leaf.c_str(), &st, AT_SYMLINK_NOFOLLOW) != 0)
    return errno == ENOENT ? Status::kNotFound : Status::kIoError;
  return S_ISREG(st.st_mode) && st.st_nlink == 1 && st.st_uid == geteuid() &&
                 (st.st_mode & 07077) == 0
             ? Status::kOk : Status::kUnsafeFile;
}

AtomicReadResult ReadAt(int dir, const Path& leaf, size_t cap) {
  const auto status = Inspect(dir, leaf);
  if (status != Status::kOk) return {status, {}};
  Fd file(RetryEintr([&] {
    return openat(dir, leaf.c_str(),
                  O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
  }));
  if (file.get() < 0) {
    if (errno == ELOOP) return {Status::kUnsafeFile, {}};
    if (errno == ENOENT) return {Status::kNotFound, {}};
    return {Status::kIoError, {}};
  }
  struct stat st {};
  if (fstat(file.get(), &st) != 0) return {Status::kIoError, {}};
  if (!S_ISREG(st.st_mode) || st.st_nlink != 1 || st.st_uid != geteuid() ||
      (st.st_mode & 07077) != 0)
    return {Status::kUnsafeFile, {}};
  if (st.st_size < 0 || static_cast<uintmax_t>(st.st_size) > cap)
    return {Status::kTooLarge, {}};
  std::array<char, 8192> buf{};
  std::string content;
  for (;;) {
    const auto n = read(file.get(), buf.data(), buf.size());
    if (n == 0) return {Status::kOk, std::move(content)};
    if (n < 0) {
      if (errno == EINTR) continue;
      return {Status::kIoError, {}};
    }
    if (static_cast<size_t>(n) > cap - content.size())
      return {Status::kTooLarge, {}};
    content.append(buf.data(), static_cast<size_t>(n));
  }
}

bool Sync(int fd) {
  int rc;
  do { rc = fsync(fd); } while (rc < 0 && errno == EINTR);
  return rc == 0;
}

bool SyncFile(int fd) {
#if defined(__APPLE__)
  int rc;
  do { rc = fcntl(fd, F_FULLFSYNC); } while (rc < 0 && errno == EINTR);
  if (rc == 0) return true;
  if (errno != EINVAL && errno != ENOTSUP && errno != EOPNOTSUPP &&
      errno != ENOTTY && errno != ENOSYS)
    return false;
#endif
  return Sync(fd);
}

class Temp {
 public:
  explicit Temp(int dir) : dir_(dir) {}
  ~Temp() { if (!name_.empty()) unlinkat(dir_, name_.c_str(), 0); }
  Temp(const Temp&) = delete;
  Temp& operator=(const Temp&) = delete;

  bool Stage(std::string_view bytes) {
    static std::atomic<uint64_t> seq{0};
    std::random_device rd;
    for (int i = 0; i < 128; ++i) {
      const uint64_t rnd =
          (static_cast<uint64_t>(rd()) << 32) ^ static_cast<uint64_t>(rd());
      auto name = ".cairn-tmp-" + std::to_string(getpid()) + "-" +
                  std::to_string(seq.fetch_add(1, std::memory_order_relaxed)) +
                  "-" + std::to_string(rnd);
      Fd file(openat(dir_, name.c_str(), O_WRONLY | O_CREAT | O_EXCL |
                     O_NOFOLLOW | O_CLOEXEC, 0600));
      if (file.get() < 0) {
        if (errno == EEXIST || errno == EINTR) continue;
        return false;
      }
      name_.swap(name);
      if (RetryEintr([&] { return fchmod(file.get(), 0600); }) != 0)
        return false;
      while (!bytes.empty()) {
        const auto n = write(file.get(), bytes.data(), bytes.size());
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return false;
        bytes = bytes.substr(static_cast<size_t>(n));
      }
      return SyncFile(file.get()) && file.Close();
    }
    return false;
  }

  bool Install(const Path& leaf) {
    const auto status = Inspect(dir_, leaf);
    if (status != Status::kOk && status != Status::kNotFound) return false;
    if (renameat(dir_, name_.c_str(), dir_, leaf.c_str()) != 0) return false;
    name_.clear();
    return SyncFile(dir_);
  }

 private:
  int dir_;
  std::string name_;
};

bool WriteAt(int dir, const Path& leaf, std::string_view payload,
             const AtomicWriteOptions& opts, const FaultInjector* fault) {
  const size_t cap = std::min(opts.max_bytes, kMaxStoreFileBytes);
  if (payload.size() > cap) return false;
  const auto current = Inspect(dir, leaf);
  if (current != Status::kOk && current != Status::kNotFound) return false;
  Temp next(dir);
  if (!next.Stage(payload) ||
      (fault && fault->fail_after_temp_write))
    return false;
  if (opts.create_backup) {
    const Path backup = BackupPathFor(leaf);
    const auto status = Inspect(dir, backup);
    if (status != Status::kOk && status != Status::kNotFound) return false;
    if (current == Status::kOk) {
      if (fault && fault->fail_on_backup) return false;
      const auto old = ReadAt(dir, leaf, kMaxStoreFileBytes);
      Temp saved(dir);
      if (old.status != Status::kOk || !saved.Stage(old.content) ||
          !saved.Install(backup))
        return false;
    }
  }
  return !(fault && fault->fail_before_rename) && next.Install(leaf);
}

std::optional<uint64_t> ParseMarker(const AtomicReadResult& marker) {
  if (marker.status == Status::kNotFound) return std::nullopt;
  if (marker.status == Status::kOk && !marker.content.empty()) {
    uint64_t epoch = 0;
    const char* end = std::to_address(marker.content.end());
    const auto parsed = std::from_chars(marker.content.data(), end, epoch);
    if (parsed.ec == std::errc{} && parsed.ptr == end) return epoch;
  }
  return kInvalidDeletionEpoch;
}

bool SweepOrphanTemps(int dir) {
  const int dup_fd = dup(dir);
  if (dup_fd < 0) return false;
  DIR* d = fdopendir(dup_fd);
  if (!d) { close(dup_fd); return false; }
  bool ok = true;
  while (struct dirent* ent = readdir(d)) {
    if (std::string_view(ent->d_name).starts_with(".cairn-tmp-")) {
      if (RetryEintr([&] { return unlinkat(dir, ent->d_name, 0); }) != 0 &&
          errno != ENOENT)
        ok = false;
    }
  }
  closedir(d);
  return ok && SyncFile(dir);
}

}  // namespace

Path BackupPathFor(const Path& target) { return Path(target).concat(".bak"); }
Path PendingDeletePathFor(const Path& target) {
  return Path(target).concat(".deleting");
}

AtomicReadResult ReadSecureFile(const Path& path, size_t max_bytes) {
  const Fd dir(OpenParent(path, false));
  if (dir.get() < 0) {
    if (errno == ENOENT) return {Status::kNotFound, {}};
    return {errno == ELOOP || errno == ENOTDIR || errno == EPERM
                ? Status::kUnsafeFile : Status::kIoError, {}};
  }
  return ReadAt(dir.get(), path.filename(),
                std::min(max_bytes, kMaxStoreFileBytes));
}

bool WriteFileAtomically(const Path& target, std::string_view payload,
                         const AtomicWriteOptions& opts,
                         const FaultInjector* fault) {
  if (payload.size() > std::min(opts.max_bytes, kMaxStoreFileBytes)) return false;
  const Fd dir(OpenParent(target, true));
  if (dir.get() < 0 ||
      Inspect(dir.get(), PendingDeletePathFor(target.filename())) !=
          Status::kNotFound)
    return false;
  return WriteAt(dir.get(), target.filename(), payload, opts, fault);
}

bool BeginDeletionEpoch(const Path& target, uint64_t epoch) {
  if (epoch == kInvalidDeletionEpoch) return false;
  const Fd dir(OpenParent(target, true));
  const auto leaf = PendingDeletePathFor(target.filename());
  if (dir.get() < 0) return false;
  const auto old = ReadAt(dir.get(), leaf, 20);
  if (old.status != Status::kNotFound)
    return old.status == Status::kOk && old.content == std::to_string(epoch) &&
           SyncFile(dir.get());
  return WriteAt(dir.get(), leaf, std::to_string(epoch), {false, 20}, nullptr);
}

std::optional<uint64_t> ReadPendingDeletionEpoch(const Path& target) {
  const Fd dir(OpenParent(target, false));
  if (dir.get() < 0) {
    if (errno == ENOENT) return std::nullopt;
    return kInvalidDeletionEpoch;
  }
  return ParseMarker(ReadAt(dir.get(), PendingDeletePathFor(target.filename()), 20));
}

bool FinishDeletionEpoch(const Path& target, std::string_view payload) {
  if (payload.size() > kMaxStoreFileBytes) return false;
  const Fd dir(OpenParent(target, false));
  if (dir.get() < 0) return false;
  const auto leaf = target.filename();
  const auto marker = PendingDeletePathFor(leaf);
  const auto epoch = ParseMarker(ReadAt(dir.get(), marker, 20));
  if (!epoch || *epoch == kInvalidDeletionEpoch) return false;
  const auto target_status = Inspect(dir.get(), leaf);
  if (target_status != Status::kOk && target_status != Status::kNotFound)
    return false;
  const auto backup = BackupPathFor(leaf);
  const auto status = Inspect(dir.get(), backup);
  if (status == Status::kOk) {
    if (RetryEintr([&] { return unlinkat(dir.get(), backup.c_str(), 0); }) != 0 ||
        !SyncFile(dir.get()))
      return false;
  } else if (status != Status::kNotFound) {
    return false;
  }
  if (!WriteAt(dir.get(), leaf, payload, {false, kMaxStoreFileBytes}, nullptr))
    return false;
  if (!SweepOrphanTemps(dir.get())) return false;
  return RetryEintr([&] { return unlinkat(dir.get(), marker.c_str(), 0); }) == 0 &&
         SyncFile(dir.get());
}

bool SweepOrphanTemps(int dir) {
  const int dup_fd = dup(dir);
  if (dup_fd < 0) return false;
  DIR* d = fdopendir(dup_fd);
  if (!d) { close(dup_fd); return false; }
  bool ok = true;
  while (struct dirent* ent = readdir(d)) {
    if (std::string_view(ent->d_name).starts_with(".cairn-tmp-")) {
      if (RetryEintr([&] { return unlinkat(dir, ent->d_name, 0); }) != 0 &&
          errno != ENOENT)
        ok = false;
    }
  }
  closedir(d);
  return ok && SyncFile(dir);
}

}  // namespace cairn
