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
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl(
                 R"(https://accounts.google.com\signin)"),
             "backslash authority separator accounts.google.com");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl(
                 R"(https://github.com\login)"),
             "backslash authority separator github.com/login");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl(
                 "  BLOB:  filesystem:https://accounts.google.com/1234"),
             "nested blob+filesystem wrapper with whitespace");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl(
                 "blob:blob:blob:blob:blob:https://example.com/"),
             "excessively nested wrapper fails closed");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl("chrome://settings"),
             "chrome://settings blocked");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl("chrome-untrusted://terminal"),
             "chrome-untrusted:// blocked");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl(
                 "devtools://devtools/bundled/inspector.html"),
             "devtools:// blocked");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl("chrome:settings"),
             "non-hierarchical chrome:settings blocked");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl("https://github.com//LOGIN"),
             "github //LOGIN normalized");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl(
                 "https://github.com/x/../%6c%6f%67%69%6e"),
             "github dot-segment + percent-decoded login");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl(
                 "https://github.com/%2e%2e/sessions/two-factor"),
             "github percent-decoded dot-segment sessions");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl(
                 "view-source:https://accounts.google.com/signin"),
             "view-source wrapper auth origin");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl("view-source:chrome://settings"),
             "view-source wrapper chrome://settings");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl(
                 "chrome:settings?next=https://example.com"),
             "non-hierarchical chrome: with :// in query");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl(
                 "https:///accounts.google.com/signin"),
             "triple slash canonicalized");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl(
                 "https://%61ccounts.google.com/"),
             "percent-encoded ASCII host");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl(
                 "https://accounts.\tgoogle.com/"),
             "ASCII tab stripped from host");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl(
                 "https://accounts.%00google.com/"),
             "control/NUL byte in host fails closed");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl(
                 "https://github.com/login%5coauth"),
             "github.com/login%5coauth backslash normalized");
  ExpectTrue(CairnAuthFirewall::IsAuthOriginUrl(
                 "https://gist.github.com/login/oauth"),
             "github.com subdomain /login/oauth");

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
  ExpectTrue(!CairnAuthFirewall::IsAuthOriginUrl(
                 "https://github.com/%6c%6f%67%69%6e-faq"),
             "github percent-decoded login-faq allowed");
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

  // Unmapped sessionId, omitted sessionId, and null sessionId must fail closed.
  {
    auto d = fw.EvaluateInbound(
        R"({"id":10,"sessionId":"s-unknown","method":"Runtime.evaluate","params":{"expression":"1+1"}})");
    ExpectTrue(d.action == Action::kDeny, "unmapped session Runtime.evaluate");
    ExpectEq(
        d.denial_response,
        R"({"id":10,"sessionId":"s-unknown","error":{"code":-32000,"message":"CAIRN_FIREWALL_DENIED"}})",
        "unmapped session denial payload");
  }
  for (std::string_view frame : {
           R"({"id":101,"method":"Runtime.evaluate","params":{"expression":"1+1"}})",
           R"({"id":102,"sessionId":null,"method":"Runtime.evaluate","params":{"expression":"1+1"}})",
           R"({"id":103,"method":"Runtime.callFunctionOn","params":{"functionDeclaration":"() => 1"}})",
           R"({"id":104,"sessionId":null,"method":"Page.addScriptToEvaluateOnNewDocument","params":{"source":"window.x=1"}})",
       }) {
    auto d = fw.EvaluateInbound(frame);
    ExpectTrue(d.action == Action::kDeny, frame);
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
  // Outer sessionId bound to auth/unknown target must fail closed even with benign params.targetId.
  {
    auto d = fw.EvaluateInbound(
        R"({"id":37,"sessionId":"s-auth","method":"Target.sendMessageToTarget","params":{"targetId":"t-benign-direct","message":"{\"id\":105,\"method\":\"Runtime.evaluate\",\"params\":{\"expression\":\"1\"}}"}})");
    ExpectTrue(d.action == Action::kDeny,
               "sendMessageToTarget outer auth sessionId denied");
  }
  {
    auto d = fw.EvaluateInbound(
        R"({"id":38,"sessionId":"s-unknown","method":"Target.sendMessageToTarget","params":{"targetId":"t-benign-direct","message":"{\"id\":106,\"method\":\"Runtime.evaluate\",\"params\":{\"expression\":\"1\"}}"}})");
    ExpectTrue(d.action == Action::kDeny,
               "sendMessageToTarget outer unknown sessionId denied");
  }
  // Outer auth params.sessionId + inner benign sessionId must fail closed (no inner precedence bypass).
  fw.ObserveOutbound(
      R"({"method":"Target.attachedToTarget","params":{"sessionId":"s-benign","targetInfo":{"targetId":"t-benign-direct","url":"https://example.com/ok"}}})");
  {
    auto d = fw.EvaluateInbound(
        R"({"id":39,"method":"Target.sendMessageToTarget","params":{"sessionId":"s-auth","message":"{\"id\":107,\"sessionId\":\"s-benign\",\"method\":\"Runtime.evaluate\",\"params\":{\"expression\":\"1\"}}"}})");
    ExpectTrue(d.action == Action::kDeny,
               "sendMessageToTarget outer auth params.sessionId vs inner benign denied");
  }
  {
    auto d = fw.EvaluateInbound(
        R"({"id":40,"method":"Target.sendMessageToTarget","params":{"targetId":"t-benign-direct","message":"{\"id\":108,\"sessionId\":\"s-benign\",\"method\":\"Runtime.evaluate\",\"params\":{\"expression\":\"1\"}}"}})");
    ExpectTrue(d.action == Action::kDeny,
               "sendMessageToTarget inner sessionId without matching params.sessionId denied");
  }
  // Target.sendMessageToTarget must unconditionally deny Target.attachToTarget.
  {
    auto d = fw.EvaluateInbound(
        R"({"id":41,"method":"Target.sendMessageToTarget","params":{"targetId":"t-benign-direct","message":"{\"id\":109,\"method\":\"Target.attachToTarget\",\"params\":{\"targetId\":\"t-auth\"}}"}})");
    ExpectTrue(d.action == Action::kDeny,
               "sendMessageToTarget inner Target.attachToTarget denied");
  }
  // Target.sendMessageToTarget must enforce target/session allowlist on ALL methods.
  {
    auto d = fw.EvaluateInbound(
        R"({"id":42,"method":"Target.sendMessageToTarget","params":{"sessionId":"s-auth","message":"{\"id\":110,\"method\":\"DOM.getDocument\"}"}})");
    ExpectTrue(d.action == Action::kDeny,
               "sendMessageToTarget DOM.getDocument on auth session denied");
  }
  {
    auto d = fw.EvaluateInbound(
        R"({"id":43,"method":"Target.sendMessageToTarget","params":{"targetId":"t-benign-direct","message":"{\"id\":111,\"method\":\"Page.captureScreenshot\"}"}})");
    ExpectTrue(d.action == Action::kAllow,
               "sendMessageToTarget Page.captureScreenshot on benign target allowed");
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

  // Malformed JSON, duplicate critical keys, and interior NULs must return kMalformed.
  for (std::string_view bad : {
           "",
           "not-json",
           "[]",
           R"({"id":1})",
           R"({"id":1,"method":123})",
           R"({"id":1,"method":"Runtime.evaluate")",
           R"({"id":1,"method":"Runtime.evaluate"} trailing)",
           R"({"id":{},"method":"Runtime.evaluate"})",
           R"({"id":1,"sessionId":"s-benign","sessionId":null,"method":"Runtime.evaluate"})",
           R"({"id":1,"method":"Accessibility.getFullAXTree","method":"Runtime.evaluate"})",
           R"({"id":1,"id":2,"method":"Accessibility.getFullAXTree"})",
           R"({"id":1,"method":"Target.sendMessageToTarget","params":{"targetId":"t-benign-direct","targetId":"t-auth","message":"{}"}})",
           R"({"id":1,"method":"Target.sendMessageToTarget","params":{"message":"{}","message":"{\"id\":2,\"method\":\"Runtime.evaluate\"}"}})",
           R"({"id":1,"method":"Runtime.evaluate\u0000","sessionId":"s-benign"})",
           R"({"id":1,"method":"Runtime.evaluate","sessionId":"s-benign\u0000"})",
           R"({"id":1,"method":"Target.sendMessageToTarget","params":{"targetId":"t-benign\u0000","message":"{}"}})",
       }) {
    auto d = fw.EvaluateInbound(bad);
    ExpectTrue(d.action == Action::kMalformed, bad);
  }
}

void TestDirectAttachTrackingAndNonClobbering() {
  CairnAuthFirewall fw;
  fw.UpdateTargetUrl("t-auth", "https://accounts.google.com/signin");
  fw.UpdateTargetUrl("t-benign", "https://example.com/app");

  // Direct Target.attachToTarget response must populate session_to_target_.
  {
    auto d = fw.EvaluateInbound(
        R"({"id":77,"method":"Target.attachToTarget","params":{"targetId":"t-auth","flatten":true}})");
    ExpectTrue(d.action == Action::kAllow, "direct attachToTarget auth allowed");
  }
  fw.ObserveOutbound(R"({"id":77,"result":{"sessionId":"s-direct-auth"}})");
  {
    auto d = fw.EvaluateInbound(
        R"({"id":78,"sessionId":"s-direct-auth","method":"Runtime.evaluate","params":{"expression":"document.cookie"}})");
    ExpectTrue(d.action == Action::kDeny,
               "direct attach response sessionId enforces auth origin");
  }

  {
    auto d = fw.EvaluateInbound(
        R"({"id":"attach-2","method":"Target.attachToTarget","params":{"targetId":"t-benign","flatten":true}})");
    ExpectTrue(d.action == Action::kAllow,
               "direct attachToTarget benign allowed");
  }
  fw.ObserveOutbound(
      R"({"id":"attach-2","result":{"sessionId":"s-direct-benign"}})");
  {
    auto d = fw.EvaluateInbound(
        R"({"id":79,"sessionId":"s-direct-benign","method":"Runtime.evaluate","params":{"expression":"1+1"}})");
    ExpectTrue(d.action == Action::kAllow,
               "direct attach response sessionId allows benign origin");
  }

  // Stale about:blank or empty url in Target.attachedToTarget must not clobber auth URL.
  fw.ObserveOutbound(
      R"({"method":"Target.attachedToTarget","params":{"sessionId":"s-stale-blank","targetInfo":{"targetId":"t-auth","url":"about:blank"}}})");
  {
    auto d = fw.EvaluateInbound(
        R"({"id":80,"sessionId":"s-stale-blank","method":"Runtime.evaluate","params":{"expression":"1+1"}})");
    ExpectTrue(d.action == Action::kDeny,
               "stale about:blank attachedToTarget does not clobber auth URL");
  }

  // ResetSessions clears pending attach tracking.
  {
    auto d = fw.EvaluateInbound(
        R"({"id":81,"method":"Target.attachToTarget","params":{"targetId":"t-benign","flatten":true}})");
    ExpectTrue(d.action == Action::kAllow, "pending attach before reset");
  }
  fw.ResetSessions();
  fw.ObserveOutbound(R"({"id":81,"result":{"sessionId":"s-after-reset"}})");
  {
    auto d = fw.EvaluateInbound(
        R"({"id":82,"sessionId":"s-after-reset","method":"Runtime.evaluate","params":{"expression":"1+1"}})");
    ExpectTrue(d.action == Action::kDeny,
               "ResetSessions drops pending attach correlation");
  }

  // Target.targetInfoChanged and Target.targetCreated with "" or "about:blank"
  // must not clobber an existing auth URL.
  fw.ObserveOutbound(
      R"({"method":"Target.targetInfoChanged","params":{"targetInfo":{"targetId":"t-auth","url":""}}})");
  fw.ObserveOutbound(
      R"({"method":"Target.targetCreated","params":{"targetInfo":{"targetId":"t-auth","url":"about:blank"}}})");
  {
    auto d = fw.EvaluateInbound(
        R"({"id":83,"sessionId":"s-direct-auth","method":"Runtime.evaluate","params":{"expression":"1+1"}})");
    ExpectTrue(d.action == Action::kDeny,
               "targetInfoChanged/targetCreated blank does not clobber auth URL");
  }

  // Pipelined duplicate id Target.attachToTarget must preserve FIFO order.
  {
    auto d1 = fw.EvaluateInbound(
        R"({"id":90,"method":"Target.attachToTarget","params":{"targetId":"t-auth","flatten":true}})");
    auto d2 = fw.EvaluateInbound(
        R"({"id":90,"method":"Target.attachToTarget","params":{"targetId":"t-benign","flatten":true}})");
    ExpectTrue(d1.action == Action::kAllow && d2.action == Action::kAllow,
               "pipelined duplicate id attachToTarget allowed");
  }
  fw.ObserveOutbound(R"({"id":90,"result":{"sessionId":"s-pipe-1"}})");
  fw.ObserveOutbound(R"({"id":90,"result":{"sessionId":"s-pipe-2"}})");
  {
    auto d1 = fw.EvaluateInbound(
        R"({"id":91,"sessionId":"s-pipe-1","method":"Runtime.evaluate","params":{"expression":"1"}})");
    auto d2 = fw.EvaluateInbound(
        R"({"id":92,"sessionId":"s-pipe-2","method":"Runtime.evaluate","params":{"expression":"1"}})");
    ExpectTrue(d1.action == Action::kDeny,
               "pipelined FIFO first session bound to t-auth");
    ExpectTrue(d2.action == Action::kAllow,
               "pipelined FIFO second session bound to t-benign");
  }

  // Cross-session response with matching id must not steal browser-level pending attach.
  {
    auto d = fw.EvaluateInbound(
        R"({"id":93,"method":"Target.attachToTarget","params":{"targetId":"t-auth","flatten":true}})");
    ExpectTrue(d.action == Action::kAllow, "browser-level attachToTarget queued");
  }
  fw.ObserveOutbound(
      R"({"id":93,"sessionId":"s-other","result":{"sessionId":"s-spoofed"}})");
  {
    auto d = fw.EvaluateInbound(
        R"({"id":94,"sessionId":"s-spoofed","method":"Runtime.evaluate","params":{"expression":"1"}})");
    ExpectTrue(d.action == Action::kDeny,
               "cross-session response does not bind browser-level pending attach");
  }
  fw.ObserveOutbound(R"({"id":93,"result":{"sessionId":"s-real-auth"}})");
  {
    auto d = fw.EvaluateInbound(
        R"({"id":95,"sessionId":"s-real-auth","method":"Runtime.evaluate","params":{"expression":"1"}})");
    ExpectTrue(d.action == Action::kDeny,
               "browser-level response still binds t-auth after cross-session noise");
  }
}

void TestPrivilegedUrlHelper() {
  ExpectTrue(CairnAuthFirewall::IsPrivilegedUrl("chrome://settings"),
             "chrome://settings is privileged");
  ExpectTrue(CairnAuthFirewall::IsPrivilegedUrl("view-source:chrome://settings"),
             "view-source:chrome://settings is privileged");
  ExpectTrue(
      CairnAuthFirewall::IsPrivilegedUrl(
          "chrome:settings?next=https://example.com"),
      "non-hierarchical chrome: with query :// is privileged");
  ExpectTrue(
      CairnAuthFirewall::IsPrivilegedUrl("blob:devtools://devtools/bundled"),
      "blob-wrapped devtools:// is privileged");
  ExpectTrue(
      CairnAuthFirewall::IsPrivilegedUrl(
          "view-source:view-source:view-source:view-source:view-source:https://example.com"),
      "wrapper overflow fails closed as privileged");
  ExpectTrue(
      !CairnAuthFirewall::IsPrivilegedUrl("https://accounts.google.com/"),
      "auth https origin is not a privileged browser scheme (Page.navigate allowed; CDP firewall gates methods)");
  ExpectTrue(
      !CairnAuthFirewall::IsPrivilegedUrl("data:text/html,<title>ok</title>"),
      "data URL is not privileged");
}

}  // namespace

int main() {
  TestAuthOriginNormalization();
  TestPrivilegedUrlHelper();
  TestCookieMethodsBlockedBrowserAndSession();
  TestSessionTrackingAndOriginGatedMethods();
  TestNestedParamsAndMalformedJson();
  TestDirectAttachTrackingAndNonClobbering();

  if (g_failures != 0) {
    std::cerr << g_failures << " firewall test(s) failed\n";
    return EXIT_FAILURE;
  }
  std::cout << "ALL_FIREWALL_CASES_PASS\n";
  return EXIT_SUCCESS;
}
