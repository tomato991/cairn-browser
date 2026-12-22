// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/cairn/cairn_agent_overlay_state.h"

#include <algorithm>
#include <array>
#include <cctype>
#include <cmath>

namespace cairn {
namespace {

bool ContainsSecretKeyword(std::string_view text) {
  std::string lower;
  lower.reserve(text.size());
  for (unsigned char ch : text) {
    lower.push_back(static_cast<char>(std::tolower(ch)));
  }
  constexpr std::array<std::string_view, 11> kNeedles = {
      "password", "passwd", "pwd",    "otp",    "totp",         "2fa",
      "token",    "bearer", "secret", "cookie", "authorization"};
  for (std::string_view needle : kNeedles) {
    if (lower.find(needle) != std::string::npos) {
      return true;
    }
  }
  return false;
}

}  // namespace

AgentOverlayStateMachine::AgentOverlayStateMachine() = default;
AgentOverlayStateMachine::~AgentOverlayStateMachine() = default;

std::string_view OverlayStateToString(OverlayState state) {
  switch (state) {
    case OverlayState::kIdle:
      return "idle";
    case OverlayState::kPlanning:
      return "planning";
    case OverlayState::kActing:
      return "acting";
    case OverlayState::kPaused:
      return "paused";
    case OverlayState::kWaitingUser:
      return "waiting_user";
    case OverlayState::kStopping:
      return "stopping";
    case OverlayState::kStopped:
      return "stopped";
  }
  return "idle";
}

std::string_view OverlayRiskToString(OverlayRisk risk) {
  switch (risk) {
    case OverlayRisk::kNone:
      return "none";
    case OverlayRisk::kLogin:
      return "login";
    case OverlayRisk::kTwoFactor:
      return "2fa";
    case OverlayRisk::kPayment:
      return "payment";
    case OverlayRisk::kCaptcha:
      return "captcha";
  }
  return "none";
}

std::string_view OverlayCaptionForAction(OverlayActionKind kind) {
  switch (kind) {
    case OverlayActionKind::kNavigate:
      return "正在浏览";
    case OverlayActionKind::kClick:
      return "点击控件";
    case OverlayActionKind::kType:
      return "填写表单";
    case OverlayActionKind::kScroll:
      return "滚动页面";
    case OverlayActionKind::kPlanning:
      return "正在分析";
    case OverlayActionKind::kNone:
      return "";
  }
  return "";
}

std::string RedactOverlayToken(std::string_view raw, size_t max_len) {
  if (raw.empty()) {
    return "";
  }
  if (ContainsSecretKeyword(raw)) {
    return "redacted";
  }
  std::string out;
  out.reserve(std::min(raw.size(), max_len));
  for (unsigned char ch : raw) {
    if (std::isalnum(ch) || ch == '_' || ch == '-' || ch == '.' || ch == ':') {
      out.push_back(static_cast<char>(ch));
      if (out.size() >= max_len) {
        break;
      }
    }
  }
  return out.empty() ? "unknown" : out;
}

std::vector<OverlayCommand> ComputeOverlayControls(OverlayState state,
                                                   OverlayAuthority authority) {
  if (state == OverlayState::kIdle || state == OverlayState::kStopped ||
      state == OverlayState::kStopping) {
    return {};
  }
  if (state == OverlayState::kWaitingUser ||
      authority == OverlayAuthority::kUser) {
    return {OverlayCommand::kResume, OverlayCommand::kStop};
  }
  if (state == OverlayState::kPaused) {
    return {OverlayCommand::kResume, OverlayCommand::kTakeOver,
            OverlayCommand::kStop};
  }
  return {OverlayCommand::kPause, OverlayCommand::kTakeOver,
          OverlayCommand::kStop};
}

AgentOverlayStateMachine::Record& AgentOverlayStateMachine::EnsureRecord(
    int64_t space_id) {
  auto [it, inserted] = records_.try_emplace(space_id);
  if (inserted) {
    it->second.snapshot.space_id = space_id;
    it->second.snapshot.title = "Task " + std::to_string(space_id);
  }
  return it->second;
}

const AgentOverlayStateMachine::Record* AgentOverlayStateMachine::FindRecord(
    int64_t space_id) const {
  auto it = records_.find(space_id);
  return it == records_.end() ? nullptr : &it->second;
}

bool AgentOverlayStateMachine::GrantLease(int64_t space_id,
                                          OverlayOwnership ownership,
                                          std::string_view title,
                                          bool is_reconnect,
                                          int64_t now_ms) {
  Record& rec = EnsureRecord(space_id);
  OverlaySnapshot& snap = rec.snapshot;
  if (is_reconnect &&
      (snap.authority == OverlayAuthority::kUser ||
       snap.state == OverlayState::kWaitingUser ||
       snap.state == OverlayState::kPaused ||
       snap.state == OverlayState::kStopping ||
       snap.state == OverlayState::kStopped)) {
    return false;
  }
  snap.epoch += 1;
  snap.seq += 1;
  rec.last_hint_seq = 0;
  snap.state = OverlayState::kPlanning;
  snap.authority = OverlayAuthority::kAgent;
  snap.ownership = ownership;
  snap.risk = OverlayRisk::kNone;
  if (!title.empty()) {
    snap.title = std::string(title.substr(0, 80));
  }
  snap.reason.clear();
  snap.caption = std::string(OverlayCaptionForAction(OverlayActionKind::kPlanning));
  snap.controls = ComputeOverlayControls(snap.state, snap.authority);
  snap.updated_at_ms = now_ms;
  return true;
}

bool AgentOverlayStateMachine::ApplyHint(const OverlayHint& hint,
                                         int64_t now_ms,
                                         std::string* out_reason) {
  Record& rec = EnsureRecord(hint.space_id);
  OverlaySnapshot& snap = rec.snapshot;
  if (hint.lease_epoch != snap.epoch) {
    if (out_reason) *out_reason = "stale_epoch";
    return false;
  }
  if (hint.seq <= rec.last_hint_seq) {
    if (out_reason) *out_reason = "out_of_order_seq";
    return false;
  }
  if (snap.authority != OverlayAuthority::kAgent ||
      !CanDispatchAgentInput(hint.space_id)) {
    if (out_reason) *out_reason = "agent_not_in_control";
    return false;
  }
  if (hint.navigation_epoch < snap.navigation_epoch) {
    if (out_reason) *out_reason = "stale_navigation_epoch";
    return false;
  }
  if (hint.has_point) {
    if (!std::isfinite(hint.x) || !std::isfinite(hint.y) || hint.x < 0.0 ||
        hint.y < 0.0) {
      if (out_reason) *out_reason = "invalid_point";
      return false;
    }
    snap.cursor.x = hint.x;
    snap.cursor.y = hint.y;
    snap.cursor.visible = true;
    snap.cursor.navigation_epoch = hint.navigation_epoch;
    snap.cursor.ripple = hint.phase == OverlayActionPhase::kSuccess &&
                         hint.kind == OverlayActionKind::kClick;
  }
  if (hint.kind != OverlayActionKind::kNone) {
    snap.caption = std::string(OverlayCaptionForAction(hint.kind));
    OverlayTimelineEntry entry;
    entry.seq = hint.seq;
    entry.ts_ms = now_ms;
    entry.kind = hint.kind;
    entry.phase = hint.phase;
    entry.target_type =
        RedactOverlayToken(hint.target_type.empty() ? "element" : hint.target_type);
    entry.result_code = RedactOverlayToken(
        hint.result_code.empty()
            ? (hint.phase == OverlayActionPhase::kDispatch ? "pending"
               : hint.phase == OverlayActionPhase::kSuccess ? "ok"
                                                            : "fail")
            : hint.result_code);
    entry.duration_ms = hint.duration_ms;
    snap.timeline.push_back(std::move(entry));
    while (snap.timeline.size() > kOverlayMaxTimelineEntries) {
      snap.timeline.pop_front();
    }
  }
  if (hint.state_hint == OverlayState::kPlanning ||
      hint.state_hint == OverlayState::kActing) {
    snap.state = hint.state_hint;
  }
  rec.last_hint_seq = hint.seq;
  snap.seq += 1;
  snap.controls = ComputeOverlayControls(snap.state, snap.authority);
  snap.updated_at_ms = now_ms;
  return true;
}

void AgentOverlayStateMachine::SetRiskState(int64_t space_id,
                                            OverlayRisk risk,
                                            std::string_view reason,
                                            int64_t now_ms) {
  Record& rec = EnsureRecord(space_id);
  OverlaySnapshot& snap = rec.snapshot;
  snap.risk = risk;
  if (risk != OverlayRisk::kNone) {
    snap.state = OverlayState::kWaitingUser;
    snap.authority = OverlayAuthority::kUser;
    snap.reason = reason.empty()
                      ? std::string(OverlayRiskToString(risk)) + "_required"
                      : std::string(reason);
    snap.cursor.visible = false;
    snap.cursor.ripple = false;
  } else if (!reason.empty()) {
    snap.reason = std::string(reason);
  }
  snap.seq += 1;
  snap.controls = ComputeOverlayControls(snap.state, snap.authority);
  snap.updated_at_ms = now_ms;
}

void AgentOverlayStateMachine::SetNavigationEpoch(int64_t space_id,
                                                  uint64_t navigation_epoch,
                                                  int64_t now_ms) {
  Record& rec = EnsureRecord(space_id);
  if (navigation_epoch <= rec.snapshot.navigation_epoch) {
    return;
  }
  rec.snapshot.navigation_epoch = navigation_epoch;
  rec.snapshot.cursor.visible = false;
  rec.snapshot.cursor.ripple = false;
  rec.snapshot.seq += 1;
  rec.snapshot.updated_at_ms = now_ms;
}

void AgentOverlayStateMachine::SetPendingActionCount(int64_t space_id,
                                                     uint32_t pending_count,
                                                     int64_t now_ms) {
  Record& rec = EnsureRecord(space_id);
  rec.snapshot.pending_action_count = pending_count;
  if (rec.snapshot.state == OverlayState::kStopping && pending_count == 0) {
    rec.snapshot.state = OverlayState::kStopped;
    rec.snapshot.authority = OverlayAuthority::kNone;
    rec.snapshot.reason = "stopped";
    rec.snapshot.caption.clear();
    rec.snapshot.cursor.visible = false;
    rec.snapshot.cursor.ripple = false;
    rec.snapshot.controls.clear();
  }
  rec.snapshot.seq += 1;
  rec.snapshot.updated_at_ms = now_ms;
}

bool AgentOverlayStateMachine::CanDispatchAgentInput(int64_t space_id) const {
  const Record* rec = FindRecord(space_id);
  if (!rec) {
    return true;
  }
  const OverlayState st = rec->snapshot.state;
  if (st == OverlayState::kPaused || st == OverlayState::kWaitingUser ||
      st == OverlayState::kStopping || st == OverlayState::kStopped) {
    return false;
  }
  return rec->snapshot.authority != OverlayAuthority::kUser;
}

OverlayControlResult AgentOverlayStateMachine::ControlTask(
    const OverlayControlRequest& req,
    int64_t now_ms) {
  Record& rec = EnsureRecord(req.space_id);
  OverlaySnapshot& snap = rec.snapshot;
  OverlayControlResult res;
  res.state = snap;

  if (req.lease_epoch != snap.epoch) {
    res.status = OverlayControlStatus::kRejectedStaleEpoch;
    return res;
  }
  if (!req.request_id.empty() && rec.seen_request_ids.count(req.request_id)) {
    res.status = OverlayControlStatus::kRejectedReplayedRequest;
    return res;
  }

  const bool is_borrowed_user = snap.ownership == OverlayOwnership::kUser;
  switch (req.command) {
    case OverlayCommand::kPause:
      if (snap.state != OverlayState::kPlanning &&
          snap.state != OverlayState::kActing) {
        res.status = OverlayControlStatus::kRejectedInvalidTransition;
        return res;
      }
      snap.state = OverlayState::kPaused;
      snap.reason = "paused_by_user";
      snap.cursor.ripple = false;
      break;
    case OverlayCommand::kResume:
      if (snap.state != OverlayState::kPaused &&
          snap.state != OverlayState::kWaitingUser) {
        res.status = OverlayControlStatus::kRejectedInvalidTransition;
        return res;
      }
      snap.epoch += 1;
      rec.last_hint_seq = 0;
      snap.state = OverlayState::kPlanning;
      snap.authority = OverlayAuthority::kAgent;
      snap.risk = OverlayRisk::kNone;
      snap.reason = "resumed_by_user";
      snap.caption =
          std::string(OverlayCaptionForAction(OverlayActionKind::kPlanning));
      break;
    case OverlayCommand::kTakeOver:
      snap.epoch += 1;
      rec.last_hint_seq = 0;
      snap.state = OverlayState::kWaitingUser;
      snap.authority = OverlayAuthority::kUser;
      snap.reason = "manual_takeover";
      snap.caption.clear();
      snap.cursor.visible = false;
      snap.cursor.ripple = false;
      res.revoke_lease = true;
      break;
    case OverlayCommand::kStop:
      snap.epoch += 1;
      rec.last_hint_seq = 0;
      snap.cursor.visible = false;
      snap.cursor.ripple = false;
      res.cancel_queue = true;
      res.revoke_lease = true;
      res.release_claim = is_borrowed_user;
      res.close_targets_allowed = !is_borrowed_user;
      if (snap.pending_action_count > 0) {
        snap.state = OverlayState::kStopping;
        snap.authority = OverlayAuthority::kNone;
        snap.reason = "stopping_inflight_actions";
      } else {
        snap.state = OverlayState::kStopped;
        snap.authority = OverlayAuthority::kNone;
        snap.reason =
            is_borrowed_user ? "released_user_window" : "stopped_by_user";
      }
      snap.caption.clear();
      break;
  }

  if (!req.request_id.empty()) {
    rec.seen_request_ids.insert(req.request_id);
    rec.request_id_order.push_back(req.request_id);
    while (rec.request_id_order.size() > 256) {
      rec.seen_request_ids.erase(rec.request_id_order.front());
      rec.request_id_order.pop_front();
    }
  }
  snap.seq += 1;
  snap.controls = ComputeOverlayControls(snap.state, snap.authority);
  snap.updated_at_ms = now_ms;
  res.ok = true;
  res.status = OverlayControlStatus::kAccepted;
  res.state = snap;
  return res;
}

OverlaySnapshot AgentOverlayStateMachine::GetSnapshot(int64_t space_id) const {
  const Record* rec = FindRecord(space_id);
  if (!rec) {
    OverlaySnapshot empty;
    empty.space_id = space_id;
    empty.title = "Task " + std::to_string(space_id);
    return empty;
  }
  return rec->snapshot;
}

bool AgentOverlayStateMachine::IsHandOffActive(int64_t space_id) const {
  const Record* rec = FindRecord(space_id);
  return rec && (rec->snapshot.state == OverlayState::kWaitingUser ||
                 rec->snapshot.authority == OverlayAuthority::kUser);
}

}  // namespace cairn
