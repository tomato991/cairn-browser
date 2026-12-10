// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_CAIRN_CAIRN_AUTH_FIREWALL_H_
#define CHROME_BROWSER_CAIRN_CAIRN_AUTH_FIREWALL_H_

#include <deque>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>

namespace cairn {

// Dependency-free CDP method & auth-origin firewall.
// Compiles both inside Chromium GN and standalone with host C++20.
class CairnAuthFirewall {
 public:
  struct Decision {
    enum class Action {
      kAllow,
      kDeny,
      kMalformed,
    };

    Action action = Action::kAllow;
    std::string denial_response;
  };

  CairnAuthFirewall();
  ~CairnAuthFirewall();

  CairnAuthFirewall(const CairnAuthFirewall&) = delete;
  CairnAuthFirewall& operator=(const CairnAuthFirewall&) = delete;

  Decision EvaluateInbound(std::string_view frame_json);
  void ObserveOutbound(std::string_view frame_json);

  void UpdateTargetUrl(std::string_view target_id, std::string_view url);
  void RemoveTarget(std::string_view target_id);
  void ResetSessions();
  void Reset();

  std::optional<std::string> GetTargetUrlForSession(
      std::string_view session_id) const;

  static bool IsPrivilegedUrl(std::string_view url);
  static bool IsAuthOriginUrl(std::string_view url);

 private:
  std::unordered_map<std::string, std::string> target_urls_;
  std::unordered_map<std::string, std::string> session_to_target_;
  std::unordered_map<std::string, std::deque<std::string>>
      pending_attach_targets_;
  size_t pending_attach_count_ = 0;
};

}  // namespace cairn

#endif  // CHROME_BROWSER_CAIRN_CAIRN_AUTH_FIREWALL_H_
