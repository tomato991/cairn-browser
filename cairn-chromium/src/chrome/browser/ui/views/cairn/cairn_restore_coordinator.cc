// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/cairn/cairn_restore_coordinator.h"

#include <limits>

namespace cairn {

CairnRestoreCoordinator::CairnRestoreCoordinator() = default;
CairnRestoreCoordinator::~CairnRestoreCoordinator() = default;

void CairnRestoreCoordinator::OnStoreLoaded(StoreLoadOutcome outcome,
                                            uint64_t loaded_deletion_epoch) {
  if (store_loaded_) {
    return;
  }
  store_loaded_ = true;
  if (loaded_deletion_epoch > deletion_epoch_) {
    deletion_epoch_ = loaded_deletion_epoch;
  }
  if (outcome == StoreLoadOutcome::kUnsupportedFutureVersion) {
    future_version_locked_ = true;
    phase_ = RestorePhase::kReadOnlyDegraded;
    return;
  }
  if (phase_ == RestorePhase::kLoadStore ||
      (phase_ == RestorePhase::kReadOnlyDegraded && native_outcome_received_)) {
    phase_ = RestorePhase::kWaitNativeOutcome;
  }
  TryAdvanceFromWait();
}

void CairnRestoreCoordinator::OnNativeRestoreCompleted(uint64_t generation,
                                                       int restored_tab_count) {
  (void)restored_tab_count;
  if (generation != startup_generation_ || future_version_locked_) {
    return;
  }
  // User accepted crash restore (or normal native restore finished).
  post_crash_guarded_ = false;
  native_outcome_received_ = true;
  explicit_outcome_resolved_ = true;
  if (phase_ == RestorePhase::kReadOnlyDegraded && store_loaded_) {
    // Late restore completion after timeout recovers cleanly to reconcile.
    phase_ = RestorePhase::kWaitNativeOutcome;
  }
  TryAdvanceFromWait();
}

void CairnRestoreCoordinator::OnStartupNoRestore(uint64_t generation) {
  if (generation != startup_generation_ || future_version_locked_) {
    return;
  }
  if (post_crash_guarded_) {
    // Post-crash startup must remain guarded until restore or explicit action.
    return;
  }
  native_outcome_received_ = true;
  TryAdvanceFromWait();
}

void CairnRestoreCoordinator::OnPostCrashLaunch(uint64_t generation) {
  if (generation != startup_generation_ || future_version_locked_ ||
      explicit_outcome_resolved_) {
    return;
  }
  post_crash_guarded_ = true;
  native_outcome_received_ = false;
  had_clean_reconcile_ = false;
  if (store_loaded_ && phase_ != RestorePhase::kReadOnlyDegraded) {
    phase_ = RestorePhase::kWaitNativeOutcome;
  }
}

void CairnRestoreCoordinator::OnRestoreTimeout(uint64_t generation) {
  if (generation != startup_generation_ || future_version_locked_) {
    return;
  }
  if (phase_ == RestorePhase::kLoadStore ||
      phase_ == RestorePhase::kWaitNativeOutcome) {
    phase_ = RestorePhase::kReadOnlyDegraded;
  }
}

void CairnRestoreCoordinator::OnReconcileCompleted(bool had_live_groups) {
  (void)had_live_groups;
  if (future_version_locked_ || post_crash_guarded_) {
    return;
  }
  if (phase_ == RestorePhase::kReconcile) {
    had_clean_reconcile_ = true;
    phase_ = RestorePhase::kLive;
  }
}

void CairnRestoreCoordinator::OnExplicitUserSpaceAction() {
  if (future_version_locked_ || phase_ == RestorePhase::kReadOnlyDegraded) {
    return;
  }
  if (post_crash_guarded_) {
    post_crash_guarded_ = false;
    explicit_outcome_resolved_ = true;
    native_outcome_received_ = true;
    TryAdvanceFromWait();
  }
}

std::optional<WriteTicket> CairnRestoreCoordinator::IssueWriteTicket() {
  if (!can_persist() ||
      next_write_sequence_ == std::numeric_limits<uint64_t>::max()) {
    return std::nullopt;
  }
  WriteTicket ticket;
  ticket.sequence = next_write_sequence_++;
  ticket.deletion_epoch = deletion_epoch_;
  return ticket;
}

bool CairnRestoreCoordinator::IsWriteTicketValid(
    const WriteTicket& ticket) const {
  if (!can_persist()) {
    return false;
  }
  return ticket.sequence >= min_valid_write_sequence_ &&
         ticket.sequence < next_write_sequence_ &&
         ticket.deletion_epoch == deletion_epoch_;
}

std::optional<uint64_t> CairnRestoreCoordinator::BeginHistoryPurgeFence() {
  if (!store_loaded_ || future_version_locked_ ||
      deletion_epoch_ == std::numeric_limits<uint64_t>::max()) {
    return std::nullopt;
  }
  ++deletion_epoch_;
  min_valid_write_sequence_ = next_write_sequence_;
  return deletion_epoch_;
}

void CairnRestoreCoordinator::TryAdvanceFromWait() {
  if (future_version_locked_ || post_crash_guarded_) {
    return;
  }
  if (store_loaded_ && native_outcome_received_ &&
      phase_ == RestorePhase::kWaitNativeOutcome) {
    phase_ = RestorePhase::kReconcile;
  }
}

}  // namespace cairn
