// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_CAIRN_CAIRN_AGENT_OVERLAY_STATE_H_
#define CHROME_BROWSER_CAIRN_CAIRN_AGENT_OVERLAY_STATE_H_

#include <cstdint>
#include <deque>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <vector>

namespace cairn {

inline constexpr int kOverlayProtocolVersion = 1;
inline constexpr uint32_t kOverlayMaxTimelineEntries = 64;
inline constexpr int64_t kOverlayNonceMaxTtlMs = 30000;
inline constexpr uint32_t kOverlayCursorMinIntervalMs = 33;

enum class OverlayState {
  kIdle,
  kPlanning,
  kActing,
  kPaused,
  kWaitingUser,
  kStopping,
  kStopped,
};

enum class OverlayAuthority {
  kNone,
  kAgent,
  kUser,
};

enum class OverlayOwnership {
  kAgent,
  kUser,
  kAgentDelegatedToUser,
};

enum class OverlayRisk {
  kNone,
  kLogin,
  kTwoFactor,
  kPayment,
  kCaptcha,
};

enum class OverlayActionKind {
  kNone,
  kNavigate,
  kClick,
  kType,
  kScroll,
  kPlanning,
};

enum class OverlayActionPhase {
  kDispatch,
  kSuccess,
  kFail,
};

enum class OverlayCommand {
  kPause,
  kResume,
  kTakeOver,
  kStop,
};

enum class OverlayControlStatus {
  kAccepted,
  kRejectedStaleEpoch,
  kRejectedInvalidCommand,
  kRejectedInvalidTransition,
  kRejectedReplayedRequest,
};

struct OverlayCursorState {
  double x = 0.0;
  double y = 0.0;
  bool visible = false;
  bool ripple = false;
  uint64_t navigation_epoch = 0;
};

struct OverlayTimelineEntry {
  uint64_t seq = 0;
  int64_t ts_ms = 0;
  OverlayActionKind kind = OverlayActionKind::kNone;
  OverlayActionPhase phase = OverlayActionPhase::kDispatch;
  std::string target_type;
  std::string result_code;
  uint32_t duration_ms = 0;
};

struct OverlaySnapshot {
  int overlay_protocol = kOverlayProtocolVersion;
  int64_t space_id = 0;
  uint64_t epoch = 0;
  uint64_t seq = 0;
  uint64_t navigation_epoch = 0;
  OverlayState state = OverlayState::kIdle;
  OverlayAuthority authority = OverlayAuthority::kNone;
  OverlayOwnership ownership = OverlayOwnership::kAgent;
  OverlayRisk risk = OverlayRisk::kNone;
  std::string title;
  std::string caption;
  std::string reason;
  std::vector<OverlayCommand> controls;
  uint32_t pending_action_count = 0;
  OverlayCursorState cursor;
  std::deque<OverlayTimelineEntry> timeline;
  int64_t updated_at_ms = 0;
};

struct OverlayHint {
  int64_t space_id = 0;
  uint64_t lease_epoch = 0;
  uint64_t seq = 0;
  OverlayState state_hint = OverlayState::kActing;
  OverlayActionKind kind = OverlayActionKind::kNone;
  OverlayActionPhase phase = OverlayActionPhase::kDispatch;
  bool has_point = false;
  double x = 0.0;
  double y = 0.0;
  uint64_t navigation_epoch = 0;
  std::string target_type;
  std::string result_code;
  uint32_t duration_ms = 0;
};

struct OverlayControlRequest {
  int64_t space_id = 0;
  uint64_t lease_epoch = 0;
  std::string request_id;
  OverlayCommand command = OverlayCommand::kPause;
};

struct OverlayControlResult {
  bool ok = false;
  OverlayControlStatus status = OverlayControlStatus::kAccepted;
  bool release_claim = false;
  bool cancel_queue = false;
  bool revoke_lease = false;
  bool close_targets_allowed = false;
  OverlaySnapshot state;
};

std::string_view OverlayStateToString(OverlayState state);
std::string_view OverlayRiskToString(OverlayRisk risk);
std::string_view OverlayCaptionForAction(OverlayActionKind kind);
std::string RedactOverlayToken(std::string_view raw, size_t max_len = 24);
std::vector<OverlayCommand> ComputeOverlayControls(OverlayState state,
                                                   OverlayAuthority authority);

// Pure C++20 authoritative state machine shared between Chromium Views HUD and
// standalone clang++ unit tests (zero renderer-side trust).
class AgentOverlayStateMachine {
 public:
  AgentOverlayStateMachine();
  ~AgentOverlayStateMachine();

  bool GrantLease(int64_t space_id,
                  OverlayOwnership ownership,
                  std::string_view title,
                  bool is_reconnect,
                  int64_t now_ms);

  bool ApplyHint(const OverlayHint& hint,
                 int64_t now_ms,
                 std::string* out_reason = nullptr);

  void SetRiskState(int64_t space_id,
                    OverlayRisk risk,
                    std::string_view reason,
                    int64_t now_ms);

  void SetNavigationEpoch(int64_t space_id,
                          uint64_t navigation_epoch,
                          int64_t now_ms);

  void SetPendingActionCount(int64_t space_id,
                             uint32_t pending_count,
                             int64_t now_ms);

  bool CanDispatchAgentInput(int64_t space_id) const;

  OverlayControlResult ControlTask(const OverlayControlRequest& req,
                                   int64_t now_ms);

  OverlaySnapshot GetSnapshot(int64_t space_id) const;

  bool IsHandOffActive(int64_t space_id) const;

 private:
  struct Record {
    OverlaySnapshot snapshot;
    uint64_t last_hint_seq = 0;
    std::unordered_set<std::string> seen_request_ids;
    std::deque<std::string> request_id_order;
  };

  Record& EnsureRecord(int64_t space_id);
  const Record* FindRecord(int64_t space_id) const;

  std::unordered_map<int64_t, Record> records_;
};

}  // namespace cairn

#endif  // CHROME_BROWSER_CAIRN_CAIRN_AGENT_OVERLAY_STATE_H_
