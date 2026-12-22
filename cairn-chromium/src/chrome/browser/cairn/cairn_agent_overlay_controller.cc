// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/cairn/cairn_agent_overlay_controller.h"

#include "base/no_destructor.h"
#include "base/time/time.h"

namespace cairn {
namespace {

int64_t NowMs() {
  return (base::TimeTicks::Now() - base::TimeTicks()).InMilliseconds();
}

}  // namespace

CairnAgentOverlayController::CairnAgentOverlayController() = default;
CairnAgentOverlayController::~CairnAgentOverlayController() = default;

void CairnAgentOverlayController::AddObserver(Observer* observer) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(ui_sequence_checker_);
  observers_.AddObserver(observer);
}

void CairnAgentOverlayController::RemoveObserver(Observer* observer) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(ui_sequence_checker_);
  observers_.RemoveObserver(observer);
}

bool CairnAgentOverlayController::GrantLease(int64_t space_id,
                                             OverlayOwnership ownership,
                                             std::string_view title,
                                             bool is_reconnect) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(ui_sequence_checker_);
  const bool granted =
      machine_.GrantLease(space_id, ownership, title, is_reconnect, NowMs());
  if (granted) {
    NotifyChanged(space_id);
  }
  return granted;
}

bool CairnAgentOverlayController::ApplyHint(const OverlayHint& hint,
                                            std::string* out_reason) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(ui_sequence_checker_);
  const bool accepted = machine_.ApplyHint(hint, NowMs(), out_reason);
  if (accepted) {
    NotifyChanged(hint.space_id);
  }
  return accepted;
}

void CairnAgentOverlayController::SetRiskState(int64_t space_id,
                                               OverlayRisk risk,
                                               std::string_view reason) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(ui_sequence_checker_);
  machine_.SetRiskState(space_id, risk, reason, NowMs());
  NotifyChanged(space_id);
}

void CairnAgentOverlayController::SetNavigationEpoch(
    int64_t space_id,
    uint64_t navigation_epoch) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(ui_sequence_checker_);
  machine_.SetNavigationEpoch(space_id, navigation_epoch, NowMs());
  NotifyChanged(space_id);
}

void CairnAgentOverlayController::SetPendingActionCount(int64_t space_id,
                                                        uint32_t pending_count) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(ui_sequence_checker_);
  machine_.SetPendingActionCount(space_id, pending_count, NowMs());
  NotifyChanged(space_id);
}

OverlayControlResult CairnAgentOverlayController::ControlTask(
    const OverlayControlRequest& req) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(ui_sequence_checker_);
  OverlayControlResult res = machine_.ControlTask(req, NowMs());
  if (res.ok) {
    NotifyChanged(req.space_id);
  }
  return res;
}

bool CairnAgentOverlayController::CanDispatchAgentInput(int64_t space_id) const {
  DCHECK_CALLED_ON_VALID_SEQUENCE(ui_sequence_checker_);
  return machine_.CanDispatchAgentInput(space_id);
}

bool CairnAgentOverlayController::IsHandOffActive(int64_t space_id) const {
  DCHECK_CALLED_ON_VALID_SEQUENCE(ui_sequence_checker_);
  return machine_.IsHandOffActive(space_id);
}

OverlaySnapshot CairnAgentOverlayController::GetSnapshot(int64_t space_id) const {
  DCHECK_CALLED_ON_VALID_SEQUENCE(ui_sequence_checker_);
  return machine_.GetSnapshot(space_id);
}

void CairnAgentOverlayController::NotifyChanged(int64_t space_id) {
  const OverlaySnapshot snap = machine_.GetSnapshot(space_id);
  for (Observer& observer : observers_) {
    observer.OnOverlaySnapshotChanged(snap);
  }
}

CairnAgentOverlayController* GetSharedOverlayController() {
  static base::NoDestructor<CairnAgentOverlayController> instance;
  return instance.get();
}

}  // namespace cairn
