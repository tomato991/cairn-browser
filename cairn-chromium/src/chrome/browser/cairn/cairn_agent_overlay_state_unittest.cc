// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/cairn/cairn_agent_overlay_state.h"

#include <cassert>
#include <iostream>

int main() {
  using namespace cairn;
  AgentOverlayStateMachine sm;

  // Initial grant sets epoch=1, planning state, agent authority.
  assert(sm.GrantLease(1, OverlayOwnership::kUser, "User Doc", false, 100));
  auto snap = sm.GetSnapshot(1);
  assert(snap.epoch == 1);
  assert(snap.state == OverlayState::kPlanning);
  assert(sm.CanDispatchAgentInput(1));

  // Accept valid hint and redact secrets.
  OverlayHint ok;
  ok.space_id = 1;
  ok.lease_epoch = 1;
  ok.seq = 10;
  ok.state_hint = OverlayState::kActing;
  ok.kind = OverlayActionKind::kClick;
  ok.phase = OverlayActionPhase::kSuccess;
  ok.has_point = true;
  ok.x = 120.5;
  ok.y = 240.0;
  ok.target_type = "bearer_secret_input";
  assert(sm.ApplyHint(ok, 110));
  snap = sm.GetSnapshot(1);
  assert(snap.caption == "点击控件");
  assert(snap.cursor.ripple);
  assert(snap.timeline.size() == 1);
  assert(snap.timeline.front().target_type == "redacted");

  // 1000 stale/out-of-order hints rejected.
  int accepted_bad = 0;
  for (int i = 0; i < 1000; ++i) {
    OverlayHint bad = ok;
    bad.lease_epoch = (i % 3 == 0) ? 0 : 1;
    bad.seq = (i % 2 == 0) ? 10 : static_cast<uint64_t>(9 - (i % 8));
    if (sm.ApplyHint(bad, 120 + i)) {
      accepted_bad++;
    }
  }
  assert(accepted_bad == 0);

  // 20 rounds Borrowed Dock takeover/stop preserve user tabs and block reconnect.
  for (int r = 0; r < 20; ++r) {
    assert(sm.GrantLease(1, OverlayOwnership::kUser, "User Doc", false, 2000 + r));
    uint64_t epoch = sm.GetSnapshot(1).epoch;
    auto to = sm.ControlTask(
        {1, epoch, "to-" + std::to_string(r), OverlayCommand::kTakeOver},
        2100 + r);
    assert(to.ok);
    assert(to.revoke_lease);
    assert(sm.IsHandOffActive(1));
    assert(!sm.CanDispatchAgentInput(1));
    assert(!sm.GrantLease(1, OverlayOwnership::kUser, "User Doc", true, 2110 + r));
    auto st = sm.ControlTask(
        {1, to.state.epoch, "st-" + std::to_string(r), OverlayCommand::kStop},
        2120 + r);
    assert(st.ok);
    assert(st.release_claim);
    assert(!st.close_targets_allowed);
  }

  // Replayed request ID rejected.
  assert(sm.GrantLease(2, OverlayOwnership::kAgent, "Agent Tab", false, 3000));
  uint64_t ep2 = sm.GetSnapshot(2).epoch;
  assert(sm.ControlTask({2, ep2, "req-1", OverlayCommand::kPause}, 3010).ok);
  auto replay = sm.ControlTask({2, ep2, "req-1", OverlayCommand::kResume}, 3020);
  assert(!replay.ok);
  assert(replay.status == OverlayControlStatus::kRejectedReplayedRequest);

  // Stopping with pending actions enters kStopping first.
  sm.SetPendingActionCount(2, 3, 3030);
  auto stopping = sm.ControlTask({2, ep2, "stop-2", OverlayCommand::kStop}, 3040);
  assert(stopping.ok);
  assert(stopping.state.state == OverlayState::kStopping);
  assert(stopping.state.pending_action_count == 3);
  sm.SetPendingActionCount(2, 0, 3050);
  assert(sm.GetSnapshot(2).state == OverlayState::kStopped);

  std::cout << "cairn_agent_overlay_state_unittest: ALL PASS" << std::endl;
  return 0;
}
