// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_RESTORE_COORDINATOR_H_
#define CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_RESTORE_COORDINATOR_H_

#include <cstdint>
#include <optional>

namespace cairn {

enum class RestorePhase {
  kLoadStore,
  kWaitNativeOutcome,
  kReconcile,
  kLive,
  kReadOnlyDegraded,
};

enum class StoreLoadOutcome {
  kOk,
  kNotFound,
  kCorruptRecoveredFromBackup,
  kCorruptFresh,
  kUnsupportedFutureVersion,
};

struct WriteTicket {
  uint64_t sequence = 0;
  uint64_t deletion_epoch = 0;
};

// Deterministic positive-barrier startup restore & write-fencing state machine.
// Ensures empty TabStrip states during async/out-of-order session restore or
// post-crash launches never clobber persisted Space metadata on disk.
class CairnRestoreCoordinator {
 public:
  CairnRestoreCoordinator();
  ~CairnRestoreCoordinator();

  RestorePhase phase() const { return phase_; }
  uint64_t startup_generation() const { return startup_generation_; }
  uint64_t deletion_epoch() const { return deletion_epoch_; }
  bool is_future_version_locked() const { return future_version_locked_; }
  bool is_post_crash_guarded() const { return post_crash_guarded_; }
  bool can_mutate() const { return !future_version_locked_; }
  bool can_persist() const {
    return phase_ == RestorePhase::kLive && !future_version_locked_ &&
           !post_crash_guarded_;
  }
  bool preserve_on_empty() const { return phase_ != RestorePhase::kLive; }
  bool preserve_unmatched() const {
    return phase_ == RestorePhase::kReconcile || post_crash_guarded_ ||
           !had_clean_reconcile_;
  }

  void OnStoreLoaded(StoreLoadOutcome outcome, uint64_t loaded_deletion_epoch);
  void OnNativeRestoreCompleted(uint64_t generation, int restored_tab_count);
  void OnStartupNoRestore(uint64_t generation);
  void OnPostCrashLaunch(uint64_t generation);
  void OnRestoreTimeout(uint64_t generation);
  // Called after first post-outcome reconcile against live TabGroupModel.
  void OnReconcileCompleted(bool had_live_groups);
  // Explicit user Space creation/edit after a post-crash dismiss releases the
  // crash guard only when not future-version locked.
  void OnExplicitUserSpaceAction();

  // Issues a fenced write ticket, or nullopt if persistence is blocked.
  std::optional<WriteTicket> IssueWriteTicket();
  // Returns true iff a queued/in-flight write is still valid to flush to disk.
  bool IsWriteTicketValid(const WriteTicket& ticket) const;
  // Advances deletion_epoch and invalidates all earlier queued write tickets.
  std::optional<uint64_t> BeginHistoryPurgeFence();

 private:
  void TryAdvanceFromWait();

  RestorePhase phase_ = RestorePhase::kLoadStore;
  uint64_t startup_generation_ = 1;
  uint64_t next_write_sequence_ = 1;
  uint64_t min_valid_write_sequence_ = 1;
  uint64_t deletion_epoch_ = 0;

  bool store_loaded_ = false;
  bool native_outcome_received_ = false;
  bool explicit_outcome_resolved_ = false;
  bool future_version_locked_ = false;
  bool post_crash_guarded_ = false;
  bool had_clean_reconcile_ = false;
};

}  // namespace cairn

#endif  // CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_RESTORE_COORDINATOR_H_
