// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/cairn/cairn_auth_firewall.h"

#include <cstdlib>
#include <iostream>
#include <string>
#include <string_view>

namespace {

using cairn::CairnAuthFirewall;
using Action = CairnAuthFirewall::Decision::Action;

int g_failures = 0;

void ExpectTrue(bool cond, std::string_view name) {
  if (!cond) {
    std::cerr << "FAIL: " << name << "\n";
    ++g_failures;
  }
}

void ExpectEq(std::string_view actual,
              std::string_view expected,
              std::string_view name) {
  if (actual != expected) {
    std::cerr << "FAIL: " << name << "\n  expected: " << expected
              << "\n  actual:   " << actual << "\n";
    ++g_failures;
  }
}

void TestAuthOriginNormalization() {
  // All 7 sensitive auth origins + subdomain/port/case/userinfo/query variants.
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl("https://accounts.google.com"),
             "accounts.google.com");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl(
                 "HTTPS://FOO.ACCOUNTS.GOOGLE.COM:443/v3/signin?hl=en"),
             "subdomain+port+case+query");
  ExpectTrue(
      CairnAuthFirewall::IsAuthOriginUrl("https://accounts.google.com./signin"),
      "trailing dot");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl(
                 "https://user:pass@accounts.youtube.com/accounts/SetSID"),
             "userinfo accounts.youtube.com");
  ExpectTrue(
      CairnAuthFirewall::IsAuthOriginUrl("https://myaccount.google.com/security"),
      "myaccount.google.com");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl(
                 "https://login.microsoftonline.com/common/oauth2/v2.0/authorize"),
             "login.microsoftonline.com");
  ExpectTrue(
      CairnAuthFirewall::IsAuthOriginUrl("https://sub.appleid.apple.com/auth"),
      "appleid.apple.com subdomain");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl("https://github.com/login"),
             "github.com/login");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl(
                 "https://GITHUB.COM:443/login/oauth/authorize?client_id=1"),
             "github.com/login/oauth");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl(
                 "https://github.com/sessions/two-factor"),
             "github.com/sessions/two-factor");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl(
                 "blob:https://accounts.google.com/1234-5678"),
             "blob wrapper auth origin");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl(
                 "BLOB:https://accounts.google.com/1234-5678"),
             "uppercase BLOB wrapper auth origin");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl(
                 "FileSystem:https://login.microsoftonline.com/x"),
             "mixed-case FileSystem wrapper auth origin");

  // Non-auth origins & near-miss suffixes must pass.
  ExpectTrue(!CairnAuthFirewall::IsAuthOriginUrl("https://example.com"),
             "example.com");
  ExpectTrue(!CairnAuthFirewall::IsAuthOriginUrl("https://www.google.com/search?q=cairn"),
             "www.google.com");
  ExpectTrue(!CairnAuthFirewall::IsAuthOriginUrl("https://notaccounts.google.com/"),
             "notaccounts.google.com");
  ExpectTrue(!CairnAuthFirewall::IsAuthOriginUrl("https://accounts.google.com.evil.com/"),
             "suffix spoof");
  ExpectTrue(!CairnAuthFirewall::IsAuthOriginUrl("https://github.com/openai/codex"),
             "github repo");
  ExpectTrue(!CairnAuthFirewall::IsAuthOriginUrl("https://github.com/login-faq"),
             "github login-faq");
  ExpectTrue(!CairnAuthFirewall::IsAuthOriginUrl("about:blank"), "about:blank");
}

void TestCookieMethodsBlockedBrowserAndSession() {
  CairnAuthFirewall fw;
  fw.ObserveOutbound(
      R"({"method":"Target.attachedToTarget","params":{"sessionId":"s-benign","targetInfo":{"targetId":"t1","url":"https://example.com"}}})");

  // Browser-level (no sessionId) cookie getters must be blocked.
  {
    auto d = fw.EvaluateInbound(R"({"id":1,"method":"Network.getAllCookies"})");
    ExpectTrue(d.action == Action::kDeny, "browser Network.getAllCookies deny");
    ExpectEq(
        d.denial_response,
        R"({"id":1,"error":{"code":-32000,"message":"CAIRN_FIREWALL_DENIED"}})",
        "browser Network.getAllCookies json");
  }
  {
    auto d =
        fw.EvaluateInbound(R"({"id":"req-2","method":"Network.getCookies"})");
    ExpectTrue(d.action == Action::kDeny, "browser Network.getCookies deny");
    ExpectEq(
        d.denial_response,
        R"({"id":"req-2","error":{"code":-32000,"message":"CAIRN_FIREWALL_DENIED"}})",
        "browser Network.getCookies string id");
  }
  {
    auto d = fw.EvaluateInbound(R"({"id":3,"method":"Storage.getCookies"})");
    ExpectTrue(d.action == Action::kDeny, "browser Storage.getCookies deny");
    ExpectEq(
        d.denial_response,
        R"({"id":3,"error":{"code":-32000,"message":"CAIRN_FIREWALL_DENIED"}})",
        "browser Storage.getCookies json");
  }

  // Session-level cookie getters even on benign origin must be blocked & keep sessionId.
  {
    auto d = fw.EvaluateInbound(
        R"({"id":4,"sessionId":"s-benign","method":"Network.getAllCookies"})");
    ExpectTrue(d.action == Action::kDeny, "session Network.getAllCookies deny");
    ExpectEq(
        d.denial_response,
        R"({"id":4,"sessionId":"s-benign","error":{"code":-32000,"message":"CAIRN_FIREWALL_DENIED"}})",
        "session Network.getAllCookies json");
  }
  {
    auto d = fw.EvaluateInbound(
        R"({"id":5,"sessionId":"s-benign","method":"Storage.getCookies"})");
    ExpectTrue(d.action == Action::kDeny, "session Storage.getCookies deny");
    ExpectEq(
        d.denial_response,
        R"({"id":5,"sessionId":"s-benign","error":{"code":-32000,"message":"CAIRN_FIREWALL_DENIED"}})",
        "session Storage.getCookies json");
  }
}

void TestSessionTrackingAndOriginGatedMethods() {
  CairnAuthFirewall fw;

  // Unmapped sessionId must fail closed for Runtime/Page.addScriptToEvaluateOnNewDocument.
  {
    auto d = fw.EvaluateInbound(
        R"({"id":10,"sessionId":"s-unknown","method":"Runtime.evaluate","params":{"expression":"1+1"}})");
    ExpectTrue(d.action == Action::kDeny, "unmapped session Runtime.evaluate");
    ExpectEq(
        d.denial_response,
        R"({"id":10,"sessionId":"s-unknown","error":{"code":-32000,"message":"CAIRN_FIREWALL_DENIED"}})",
        "unmapped session denial payload");
  }

  // Attach to benign origin.
  fw.ObserveOutbound(
      R"({"method":"Target.attachedToTarget","params":{"sessionId":"s-1","targetInfo":{"targetId":"t-1","url":"https://docs.python.org/3/"}}})");

  for (std::string_view frame : {
           R"({"id":11,"sessionId":"s-1","method":"Accessibility.getFullAXTree"})",
           R"({"id":12,"sessionId":"s-1","method":"Input.dispatchMouseEvent","params":{"type":"mousePressed"}})",
           R"({"id":13,"sessionId":"s-1","method":"Runtime.evaluate","params":{"expression":"navigator.webdriver"}})",
           R"({"id":14,"sessionId":"s-1","method":"Runtime.callFunctionOn","params":{"functionDeclaration":"() => 1"}})",
           R"({"id":15,"sessionId":"s-1","method":"Page.addScriptToEvaluateOnNewDocument","params":{"source":"window.x=1"}})",
       }) {
    auto d = fw.EvaluateInbound(frame);
    ExpectTrue(d.action == Action::kAllow, frame);
  }

  // Target navigates to auth origin via Target.targetInfoChanged.
  fw.ObserveOutbound(
      R"({"method":"Target.targetInfoChanged","params":{"targetInfo":{"targetId":"t-1","url":"https://accounts.google.com/v3/signin"}}})");

  for (std::string_view frame : {
           R"({"id":20,"sessionId":"s-1","method":"Runtime.evaluate","params":{"expression":"document.cookie"}})",
           R"({"id":21,"sessionId":"s-1","method":"Runtime.callFunctionOn","params":{"functionDeclaration":"() => 1"}})",
           R"({"id":22,"sessionId":"s-1","method":"Page.addScriptToEvaluateOnNewDocument","params":{"source":"window.x=1"}})",
       }) {
    auto d = fw.EvaluateInbound(frame);
    ExpectTrue(d.action == Action::kDeny, frame);
  }

  // Accessibility/Input/Page.navigate remain allowed on auth origin.
  for (std::string_view frame : {
           R"({"id":23,"sessionId":"s-1","method":"Accessibility.getFullAXTree"})",
           R"({"id":24,"sessionId":"s-1","method":"Input.dispatchMouseEvent","params":{"type":"mouseReleased"}})",
           R"({"id":25,"sessionId":"s-1","method":"Page.navigate","params":{"url":"https://example.com"}})",
       }) {
    auto d = fw.EvaluateInbound(frame);
    ExpectTrue(d.action == Action::kAllow, frame);
  }

  // Authoritative browser-side update moves target back to benign origin.
  fw.UpdateTargetUrl("t-1", "https://example.com/dashboard");
  {
    auto d = fw.EvaluateInbound(
        R"({"id":26,"sessionId":"s-1","method":"Runtime.evaluate","params":{"expression":"1+1"}})");
    ExpectTrue(d.action == Action::kAllow, "recovered benign after UpdateTargetUrl");
  }

  // Detach removes session mapping -> subsequent use fails closed.
  fw.ObserveOutbound(
      R"({"method":"Target.detachedFromTarget","params":{"sessionId":"s-1"}})");
  {
    auto d = fw.EvaluateInbound(
        R"({"id":27,"sessionId":"s-1","method":"Runtime.evaluate","params":{"expression":"1+1"}})");
    ExpectTrue(d.action == Action::kDeny, "detached session fails closed");
  }
}

void TestNestedParamsAndMalformedJson() {
  CairnAuthFirewall fw;
  fw.ObserveOutbound(
      R"({"method":"Target.attachedToTarget","params":{"sessionId":"s-auth","targetInfo":{"targetId":"t-auth","url":"https://github.com/login"}}})");

  // Nested "method" inside params must not spoof top-level method.
  {
    auto d = fw.EvaluateInbound(
        R"({"id":30,"sessionId":"s-auth","method":"Runtime.evaluate","params":{"expression":"{\"method\":\"Accessibility.getFullAXTree\"}"}})");
    ExpectTrue(d.action == Action::kDeny, "nested method spoof denied");
  }

  // Legacy Target.sendMessageToTarget smuggling must also be blocked.
  {
    auto d = fw.EvaluateInbound(
        R"({"id":31,"method":"Target.sendMessageToTarget","params":{"sessionId":"s-auth","message":"{\"id\":99,\"method\":\"Runtime.evaluate\",\"params\":{\"expression\":\"1\"}}"}})");
    ExpectTrue(d.action == Action::kDeny, "sendMessageToTarget smuggling denied");
  }
  // Target.sendMessageToTarget using params.targetId to auth target must fail closed.
  {
    auto d = fw.EvaluateInbound(
        R"({"id":32,"method":"Target.sendMessageToTarget","params":{"targetId":"t-auth","message":"{\"id\":100,\"method\":\"Runtime.evaluate\",\"params\":{\"expression\":\"1\"}}"}})");
    ExpectTrue(d.action == Action::kDeny,
               "sendMessageToTarget targetId auth denied");
  }
  // Target.sendMessageToTarget with neither sessionId nor targetId (or unknown targetId) must fail closed.
  {
    auto d = fw.EvaluateInbound(
        R"({"id":33,"method":"Target.sendMessageToTarget","params":{"targetId":"t-missing","message":"{\"id\":101,\"method\":\"Runtime.evaluate\",\"params\":{\"expression\":\"1\"}}"}})");
    ExpectTrue(d.action == Action::kDeny,
               "sendMessageToTarget unknown targetId fails closed");
  }
  {
    auto d = fw.EvaluateInbound(
        R"({"id":34,"method":"Target.sendMessageToTarget","params":{"message":"{\"id\":102,\"method\":\"Runtime.evaluate\",\"params\":{\"expression\":\"1\"}}"}})");
    ExpectTrue(d.action == Action::kDeny,
               "sendMessageToTarget missing routing id fails closed");
  }
  // Nested Target.sendMessageToTarget must be rejected unconditionally.
  {
    auto d = fw.EvaluateInbound(
        R"({"id":35,"method":"Target.sendMessageToTarget","params":{"sessionId":"s-auth","message":"{\"id\":103,\"method\":\"Target.sendMessageToTarget\",\"params\":{\"message\":\"{}\"}}"}})");
    ExpectTrue(d.action == Action::kDeny,
               "nested sendMessageToTarget denied");
  }
  // Target.sendMessageToTarget targeting known benign targetId is allowed.
  fw.UpdateTargetUrl("t-benign-direct", "https://example.com/ok");
  {
    auto d = fw.EvaluateInbound(
        R"({"id":36,"method":"Target.sendMessageToTarget","params":{"targetId":"t-benign-direct","message":"{\"id\":104,\"method\":\"Runtime.evaluate\",\"params\":{\"expression\":\"1\"}}"}})");
    ExpectTrue(d.action == Action::kAllow,
               "sendMessageToTarget benign targetId allowed");
  }
  // Non-ASCII \uXXXX and UTF-16 surrogate pairs must decode to UTF-8 cleanly.
  {
    auto d = fw.EvaluateInbound(
        R"({"id":"\u4e2d\u6587-\uD834\uDD1E","sessionId":"s-\u4e2d\u6587","method":"Network.getAllCookies"})");
    ExpectTrue(d.action == Action::kDeny, "unicode id/sessionId deny");
    ExpectEq(
        d.denial_response,
        "{\"id\":\"中文-\xF0\x9D\x84\x9E\",\"sessionId\":\"s-中文\",\"error\":{\"code\":-32000,\"message\":\"CAIRN_FIREWALL_DENIED\"}}",
        "unicode utf8 id/sessionId preserved");
  }

  // Malformed JSON inputs must return kMalformed.
  for (std::string_view bad : {
           "",
           "not-json",
           "[]",
           R"({"id":1})",
           R"({"id":1,"method":123})",
           R"({"id":1,"method":"Runtime.evaluate")",
           R"({"id":1,"method":"Runtime.evaluate"} trailing)",
           R"({"id":{},"method":"Runtime.evaluate"})",
       }) {
    auto d = fw.EvaluateInbound(bad);
    ExpectTrue(d.action == Action::kMalformed, bad);
  }
}

}  // namespace

int main() {
  TestAuthOriginNormalization();
  TestCookieMethodsBlockedBrowserAndSession();
  TestSessionTrackingAndOriginGatedMethods();
  TestNestedParamsAndMalformedJson();

  if (g_failures != 0) {
    std::cerr << g_failures << " firewall test(s) failed\n";
    return EXIT_FAILURE;
  }
  std::cout << "ALL_FIREWALL_CASES_PASS\n";
  return EXIT_SUCCESS;
}
