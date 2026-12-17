// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#ifndef CAIRN_ATOMIC_FILE_H_
#define CAIRN_ATOMIC_FILE_H_

#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <optional>
#include <string>
#include <string_view>

namespace cairn {

constexpr size_t kMaxStoreFileBytes = 4 * 1024 * 1024;
constexpr uint64_t kInvalidDeletionEpoch = UINT64_MAX;
enum class AtomicReadStatus { kOk, kNotFound, kTooLarge, kUnsafeFile, kIoError };
struct AtomicReadResult {
  AtomicReadStatus status;
  std::string content;
};
struct AtomicWriteOptions {
  bool create_backup = true;
  size_t max_bytes = kMaxStoreFileBytes;
};
struct FaultInjector {
  bool fail_after_temp_write = false;
  bool fail_before_rename = false;
  bool fail_on_backup = false;
};

// Use a trusted profile path and serialize all mutations per store.
// false before rename leaves the target alone. false after rename means
// durability is unconfirmed; the new bytes may already be visible.
AtomicReadResult ReadSecureFile(const std::filesystem::path& path,
                               size_t max_bytes = kMaxStoreFileBytes);
bool WriteFileAtomically(const std::filesystem::path& target,
                         std::string_view payload,
                         const AtomicWriteOptions& opts = {},
                         const FaultInjector* fault = nullptr);
std::filesystem::path BackupPathFor(const std::filesystem::path& target);
std::filesystem::path PendingDeletePathFor(const std::filesystem::path& target);
bool BeginDeletionEpoch(const std::filesystem::path& target, uint64_t new_epoch);
// Missing marker -> nullopt; unreadable/corrupt -> kInvalidDeletionEpoch.
// Any engaged result blocks startup data/backup loading.
std::optional<uint64_t> ReadPendingDeletionEpoch(
    const std::filesystem::path& target);
bool FinishDeletionEpoch(const std::filesystem::path& target,
                         std::string_view replacement_payload);

}  // namespace cairn

#endif  // CAIRN_ATOMIC_FILE_H_
