// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_CAIRN_CAIRN_AGENT_OVERLAY_CONTROLLER_H_
#define CHROME_BROWSER_CAIRN_CAIRN_AGENT_OVERLAY_CONTROLLER_H_

#include <cstdint>
#include <string>

#include "base/memory/weak_ptr.h"
#include "base/observer_list.h"
#include "base/observer_list_types.h"
#include "base/sequence_checker.h"
#include "chrome/browser/cairn/cairn_agent_overlay_state.h"

namespace cairn {

// UI-thread authoritative overlay controller. `CairnAgentHost` forwards
// validated private `Cairn.*` socket calls here and never exposes them to
// renderer DevTools sessions.
class CairnAgentOverlayController {
 public:
  class Observer : public base::CheckedObserver {
   public:
    virtual void OnOverlaySnapshotChanged(const OverlaySnapshot& snapshot) = 0;
  };

  CairnAgentOverlayController();
  ~CairnAgentOverlayController();

  CairnAgentOverlayController(const CairnAgentOverlayController&) = delete;
  CairnAgentOverlayController& operator=(const CairnAgentOverlayController&) =
      delete;

  void AddObserver(Observer* observer);
  void RemoveObserver(Observer* observer);

  bool GrantLease(int64_t space_id,
                  OverlayOwnership ownership,
                  std::string_view title,
                  bool is_reconnect);
  bool ApplyHint(const OverlayHint& hint, std::string* out_reason = nullptr);
  void SetRiskState(int64_t space_id,
                    OverlayRisk risk,
                    std::string_view reason);
  void SetNavigationEpoch(int64_t space_id, uint64_t navigation_epoch);
  void SetPendingActionCount(int64_t space_id, uint32_t pending_count);
  OverlayControlResult ControlTask(const OverlayControlRequest& req);

  bool CanDispatchAgentInput(int64_t space_id) const;
  bool IsHandOffActive(int64_t space_id) const;
  OverlaySnapshot GetSnapshot(int64_t space_id) const;

  base::WeakPtr<CairnAgentOverlayController> GetWeakPtr() {
    return weak_factory_.GetWeakPtr();
  }

 private:
  void NotifyChanged(int64_t space_id);

  SEQUENCE_CHECKER(ui_sequence_checker_);
  AgentOverlayStateMachine machine_;
  base::ObserverList<Observer> observers_;
  base::WeakPtrFactory<CairnAgentOverlayController> weak_factory_{this};
};

// Returns the process-wide UI-thread overlay controller shared across
// CairnAgentHost, BrowserView, and CairnTrailingToolbarControls.
CairnAgentOverlayController* GetSharedOverlayController();

}  // namespace cairn

#endif  // CHROME_BROWSER_CAIRN_CAIRN_AGENT_OVERLAY_CONTROLLER_H_
