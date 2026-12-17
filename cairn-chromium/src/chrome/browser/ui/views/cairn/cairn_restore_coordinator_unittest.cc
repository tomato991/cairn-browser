// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/cairn/cairn_restore_coordinator.h"

#include <cstdlib>
#include <iostream>

namespace {

void Check(bool cond, const char* expr, int line) {
  if (!cond) {
    std::cerr << "FAIL line " << line << ": " << expr << "\n";
    std::exit(1);
  }
}
#define CHECK(expr) Check((expr), #expr, __LINE__)

using cairn::CairnRestoreCoordinator;
using cairn::RestorePhase;
using cairn::StoreLoadOutcome;

void TestNormalRestoreBarrier() {
  CairnRestoreCoordinator c;
  CHECK(c.phase() == RestorePhase::kLoadStore);
  CHECK(!c.can_persist());
  CHECK(!c.IssueWriteTicket().has_value());

  c.OnStoreLoaded(StoreLoadOutcome::kOk, 3);
  CHECK(c.phase() == RestorePhase::kWaitNativeOutcome);
  CHECK(c.deletion_epoch() == 3);
  CHECK(!c.can_persist());
  CHECK(c.preserve_on_empty());

  // Wrong generation must be ignored.
  c.OnNativeRestoreCompleted(99, 5);
  CHECK(c.phase() == RestorePhase::kWaitNativeOutcome);

  c.OnNativeRestoreCompleted(c.startup_generation(), 5);
  CHECK(c.phase() == RestorePhase::kReconcile);
  CHECK(!c.can_persist());
  CHECK(c.preserve_unmatched());

  c.OnReconcileCompleted(/*had_live_groups=*/true);
  CHECK(c.phase() == RestorePhase::kLive);
  CHECK(c.can_persist());
  CHECK(!c.preserve_on_empty());
}

void TestOutcomeBeforeStoreLoaded() {
  CairnRestoreCoordinator c;
  // Native restore completes before async disk read returns.
  c.OnNativeRestoreCompleted(c.startup_generation(), 2);
  CHECK(c.phase() == RestorePhase::kLoadStore);
  CHECK(!c.can_persist());

  c.OnStoreLoaded(StoreLoadOutcome::kOk, 1);
  CHECK(c.phase() == RestorePhase::kReconcile);
  c.OnReconcileCompleted(/*had_live_groups=*/true);
  CHECK(c.phase() == RestorePhase::kLive);
}

void TestPostCrashGuardAndDismissOrRestore() {
  CairnRestoreCoordinator c;
  c.OnPostCrashLaunch(c.startup_generation());
  c.OnStoreLoaded(StoreLoadOutcome::kOk, 2);
  CHECK(c.is_post_crash_guarded());
  CHECK(!c.can_persist());

  // Spurious no-restore notification must NOT drop crash guard.
  c.OnStartupNoRestore(c.startup_generation());
  CHECK(!c.can_persist());
  CHECK(c.preserve_on_empty());

  // Case A: user accepts crash restore -> native restore completes -> live.
  c.OnNativeRestoreCompleted(c.startup_generation(), 4);
  CHECK(!c.is_post_crash_guarded());
  CHECK(c.phase() == RestorePhase::kReconcile);
  c.OnReconcileCompleted(/*had_live_groups=*/true);
  CHECK(c.can_persist());

  // Case B: user dismisses crash bubble and creates a new Space explicitly ->
  // must pass through kReconcile with preserve_unmatched() true before kLive.
  CairnRestoreCoordinator c2;
  c2.OnStoreLoaded(StoreLoadOutcome::kOk, 2);
  c2.OnPostCrashLaunch(c2.startup_generation());
  CHECK(!c2.can_persist());
  c2.OnExplicitUserSpaceAction();
  CHECK(c2.phase() == RestorePhase::kReconcile);
  CHECK(c2.preserve_unmatched());
  CHECK(!c2.can_persist());
  c2.OnReconcileCompleted(/*had_live_groups=*/true);
  CHECK(c2.can_persist());

  // Duplicate late OnPostCrashLaunch after explicit resolution must NOT deadlock.
  c2.OnPostCrashLaunch(c2.startup_generation());
  CHECK(c2.can_persist());
}

void TestTimeoutDegradesReadOnly() {
  CairnRestoreCoordinator c;
  c.OnStoreLoaded(StoreLoadOutcome::kOk, 0);
  c.OnRestoreTimeout(c.startup_generation());
  CHECK(c.phase() == RestorePhase::kReadOnlyDegraded);
  CHECK(!c.can_persist());
  CHECK(!c.IssueWriteTicket().has_value());
  // Explicit action must not bypass timeout degradation.
  c.OnExplicitUserSpaceAction();
  CHECK(c.phase() == RestorePhase::kReadOnlyDegraded);
  // Late native restore recovers cleanly to kReconcile.
  c.OnNativeRestoreCompleted(c.startup_generation(), 3);
  CHECK(c.phase() == RestorePhase::kReconcile);
  c.OnReconcileCompleted(/*had_live_groups=*/true);
  CHECK(c.can_persist());

  // Interleaving: native restore -> timeout -> store loaded recovers cleanly.
  CairnRestoreCoordinator c2;
  c2.OnNativeRestoreCompleted(c2.startup_generation(), 2);
  c2.OnRestoreTimeout(c2.startup_generation());
  CHECK(c2.phase() == RestorePhase::kReadOnlyDegraded);
  c2.OnStoreLoaded(StoreLoadOutcome::kOk, 1);
  CHECK(c2.phase() == RestorePhase::kReconcile);
}

void TestFutureVersionLocksPermanently() {
  CairnRestoreCoordinator c;
  c.OnStoreLoaded(StoreLoadOutcome::kUnsupportedFutureVersion, 9);
  CHECK(c.is_future_version_locked());
  CHECK(c.phase() == RestorePhase::kReadOnlyDegraded);
  c.OnNativeRestoreCompleted(c.startup_generation(), 3);
  c.OnExplicitUserSpaceAction();
  CHECK(c.phase() == RestorePhase::kReadOnlyDegraded);
  CHECK(!c.can_persist());
  CHECK(!c.BeginHistoryPurgeFence().has_value());
}

void TestHistoryPurgeCancelsInFlightWrites() {
  CairnRestoreCoordinator c;
  // Pre-load history purge fence must wait until store load finishes.
  CHECK(!c.BeginHistoryPurgeFence().has_value());
  c.OnStoreLoaded(StoreLoadOutcome::kOk, 5);
  c.OnStartupNoRestore(c.startup_generation());
  c.OnReconcileCompleted(/*had_live_groups=*/false);
  auto t1 = c.IssueWriteTicket();
  CHECK(t1.has_value());
  CHECK(c.IsWriteTicketValid(*t1));
  // Unissued future sequence ticket must be rejected.
  cairn::WriteTicket forged{t1->sequence + 10, t1->deletion_epoch};
  CHECK(!c.IsWriteTicketValid(forged));

  auto new_epoch = c.BeginHistoryPurgeFence();
  CHECK(new_epoch.has_value() && *new_epoch == 6);
  // Stale debounced write issued before Clear History is fenced out.
  CHECK(!c.IsWriteTicketValid(*t1));

  auto t2 = c.IssueWriteTicket();
  CHECK(t2.has_value() && t2->deletion_epoch == 6);
  CHECK(c.IsWriteTicketValid(*t2));
}

}  // namespace

int main() {
  TestNormalRestoreBarrier();
  TestOutcomeBeforeStoreLoaded();
  TestPostCrashGuardAndDismissOrRestore();
  TestTimeoutDegradesReadOnly();
  TestFutureVersionLocksPermanently();
  TestHistoryPurgeCancelsInFlightWrites();
  std::cout << "ALL_RESTORE_COORDINATOR_TESTS_PASS\n";
  return 0;
}
