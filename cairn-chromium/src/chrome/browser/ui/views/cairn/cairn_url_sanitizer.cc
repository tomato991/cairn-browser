// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#include "chrome/browser/ui/views/cairn/cairn_url_sanitizer.h"
#include <algorithm>
#include <array>
#include <cstdint>
#include <initializer_list>
#include <utility>
namespace cairn {
namespace {
using SV = std::string_view;
using Reason = UrlDropReason;
using Action = UrlPolicyAction;
constexpr size_t kMaxUrl = 2048;
constexpr bool Digit(char c) { return c >= '0' && c <= '9'; }
constexpr bool Lower(char c) { return c >= 'a' && c <= 'z'; }
constexpr bool Alnum(char c) { return Digit(c) || Lower(c) || (c >= 'A' && c <= 'Z'); }
constexpr char Fold(char c) { return c >= 'A' && c <= 'Z' ? c + ('a' - 'A') : c; }
int Hex(char c) { return Digit(c) ? c - '0' : Fold(c) >= 'a' && Fold(c) <= 'f'
                                                          ? Fold(c) - 'a' + 10 : -1; }
std::string Folded(SV s) {
  std::string out(s);
  for (char& c : out) c = Fold(c);
  return out;
}
bool AnyOf(SV s, std::initializer_list<SV> choices) {
  return std::find(choices.begin(), choices.end(), s) != choices.end();
}
SV Take(SV& s, SV delims) {
  const auto pos = s.find_first_of(delims);
  const SV head = s.substr(0, pos);
  s.remove_prefix(pos == SV::npos ? s.size() : pos + 1);
  return head;
}
bool SuffixHost(SV host, SV domain) {
  return host == domain || (host.size() > domain.size() && host.ends_with(domain) &&
      host[host.size() - domain.size() - 1] == '.');
}
bool HostOk(SV host) {
  // Reject IP literals, single-label and local-use names, and noncanonical forms.
  if (host.empty() || host.size() > 253 || host.ends_with('.') ||
      host.find('.') == SV::npos || SuffixHost(host, "localhost") || SuffixHost(host, "local") ||
      SuffixHost(host, "internal") || SuffixHost(host, "home.arpa") ||
      SuffixHost(host, "localdomain") || SuffixHost(host, "lan") || SuffixHost(host, "corp") ||
      SuffixHost(host, "intranet") || SuffixHost(host, "private") || SuffixHost(host, "alt") ||
      Digit(host[host.rfind('.') + 1])) return false;
  while (!host.empty()) {
    const SV label = Take(host, ".");
    if (label.empty() || label.size() > 63 || label.front() == '-' ||
        label.back() == '-' || !std::all_of(label.begin(), label.end(),
            [](char c) { return Lower(c) || Digit(c) || c == '-'; })) return false;
  }
  return true;
}
bool Decode(SV s, std::string& out) {
  out.clear();
  while (!s.empty()) {
    unsigned char c = s.front();
    if (c == '%') {
      if (s.size() < 3 || Hex(s[1]) < 0 || Hex(s[2]) < 0) return false;
      c = static_cast<unsigned char>(16 * Hex(s[1]) + Hex(s[2]));
      if (c == '/' || c == '%' || c == '?' || c == '#') return false;
      s.remove_prefix(2);
    }
    if (c < 0x20 || c == 0x7F || c == '\\') return false;
    out.push_back(static_cast<char>(c)); s.remove_prefix(1);
  }
  return true;
}
bool CredentialKey(SV key) {
  std::string folded = Folded(key);
  for (char& c : folded) if (!Alnum(c)) c = '-';
  SV s = folded;
  for (SV sub : {"x-amz-", "x-goog-", "token", "apikey", "secret", "password", "passwd",
      "credential", "bearer", "cookie", "session", "oauth", "signature", "authorization",
      "accesskey", "saml"})
    if (s.find(sub) != SV::npos) return true;
  for (SV word : {"code", "token", "state", "nonce", "sig", "signature", "key",
      "apikey", "secret", "auth", "session", "sid", "jwt", "bearer", "cookie", "pass",
      "pwd", "credential", "ticket", "otp"}) {
    if (s.starts_with(word) || s.ends_with(word)) return true;
    SV rest = s;
    while (!rest.empty()) {
      const SV seg = Take(rest, "-");
      if (seg == word || (seg.size() == word.size() + 1 && seg.starts_with(word) && seg.back() == 's'))
        return true;
    }
  }
  return false;
}
bool HasSecretPrefix(SV part, SV prefix) {
  if (part.starts_with(prefix)) return true;
  for (size_t pos = part.find(prefix); pos != SV::npos; pos = part.find(prefix, pos + 1))
    if (pos > 0 && (part[pos - 1] == '_' || part[pos - 1] == '-')) return true;
  return false;
}
bool CredentialValue(SV s) {
  bool prev_bearer = false;
  while (!s.empty()) {
    const std::string token = Folded(Take(s, " \t&;:/=?#,+\"'()[]{}\\"));
    if (token.empty()) continue;
    if (prev_bearer) return true;
    prev_bearer = (token == "bearer");
    const auto start = token.find("eyj");
    if (start != SV::npos && std::count(SV(token).substr(start).begin(), SV(token).substr(start).end(), '.') >= 2) return true;
    SV sub = token;
    while (!sub.empty()) {
      const SV part = Take(sub, ".|@!~$*^");
      for (SV prefix : {"sk-", "sk_live_", "sk_test_", "rk_live_", "rk_test_", "ghp_", "gho_",
          "ghu_", "ghs_", "ghr_", "github_pat_", "glpat-", "aiza", "xoxb-", "xoxp-", "xoxa-",
          "xoxr-", "xoxs-", "xapp-"})
        if (HasSecretPrefix(part, prefix)) return true;
      if ((part.starts_with("akia") || part.starts_with("asia")) && part.size() >= 16) return true;
    }
    if (token.starts_with("ya29.") || token.find(".ya29.") != SV::npos) return true;
  }
  return false;
}
bool CredentialAssignments(SV s) {
  // Query values may contain an encoded nested query, JSON, or an OAuth fragment.
  while (!s.empty()) {
    SV field = Take(s, "&;?/#, \t|");
    while (!field.empty()) {
      const SV key = Take(field, "=:");
      if (CredentialKey(key)) return true;
      if (field.find_first_of("=:") == SV::npos) break;
    }
  }
  return false;
}
struct Segments {
  std::array<SV, 6> parts{}; size_t count = 0;
  explicit Segments(SV s) {
    s.remove_prefix(1);
    if (!s.empty() && s.back() == '/') { count = parts.size() + 1; return; }
    while (!s.empty() && count < parts.size()) parts[count++] = Take(s, "/");
    if (!s.empty()) ++count;
  }
  SV operator[](size_t i) const { return parts[i]; }
};
bool Id(SV s, size_t min = 8, bool dot = false) {
  return s.size() >= min && s.size() <= 128 && !CredentialValue(s) &&
      std::all_of(s.begin(), s.end(), [dot](char c) {
        return Alnum(c) || c == '_' || c == '-' || (dot && c == '.');
      });
}
bool IsCloudPath(SV path, const Segments& s) {
  if (path == "/") return true;
  if (s.count == 1) return AnyOf(s[0], {"welcome", "home", "billing", "run", "logs"});
  if (s.count < 2 || s.count > 3) return false;
  return (s.count == 2 &&
      ((s[0] == "compute" && AnyOf(s[1], {"instances", "disks", "networks"})) ||
       (s[0] == "iam-admin" && AnyOf(s[1], {"iam", "serviceaccounts", "roles"})) ||
       (s[0] == "apis" && AnyOf(s[1], {"dashboard", "library", "credentials"})) ||
       (s[0] == "storage" && s[1] == "browser") ||
       (s[0] == "home" && s[1] == "dashboard") ||
       (s[0] == "run" && s[1] == "services") ||
       (s[0] == "logs" && s[1] == "query"))) ||
      (s.count == 3 && s[0] == "compute" && s[1] == "instances" && s[2] == "add");
}
std::string WorkPath(SV host, SV path, const Segments& s) {
  if (host == "github.com" && Id(s[0], 1) && Id(s[1], 1, true) &&
      !AnyOf(Folded(s[0]), {"settings", "account", "accounts", "notifications", "organizations",
        "orgs", "users", "apps", "marketplace", "codespaces", "security", "sessions",
        "session", "password_reset", "invitations", "redeem", "device", "enterprises", "logout",
        "signup", "join", "new", "billing", "topics", "search", "login", "site", "enterprise",
        "sponsors", "features", "pricing"}) &&
      (s.count == 2 ||
       (s.count == 4 && Id(s[3], 1, true) && AnyOf(s[2], {"pull", "issues", "discussions", "commit"})) ||
       (s.count == 5 && s[2] == "releases" && s[3] == "tag" && Id(s[4], 1, true))))
    return std::string(path);
  if (host == "docs.google.com" && AnyOf(s[0], {"document", "spreadsheets", "presentation"}) &&
      s[1] == "d" && Id(s[2]) && (s.count == 3 || (s.count == 4 && s[3] == "edit")))
    return std::string(s.count == 4 ? path.substr(0, path.size() - 5) : path);
  if (AnyOf(host, {"notion.so", "www.notion.so"}) && (s.count == 1 || s.count == 2)) {
    const SV page = s[s.count - 1];
    if (page.size() >= 32 && (page.size() == 32 || page[page.size() - 33] == '-')) {
      const SV id = page.substr(page.size() - 32);
      if (std::all_of(id.begin(), id.end(), [](char c) { return Hex(c) >= 0; }))
        return "/" + Folded(id);
    }
  }
  return {};
}
UrlSanitizeResult Drop(Reason why) { return {Action::kDrop, why, 0, {}}; }
}  // namespace
UrlSanitizeResult SanitizeUrlForPersistence(const ParsedUrlInput& i,
    PersistContext context, bool allow_homepage_fallback) {
  if (i.scheme != "https") return Drop(Reason::kNonHttps);
  if (i.has_userinfo) return Drop(Reason::kHasUserinfo);
  if (i.port != -1 && i.port != 443) return Drop(Reason::kNonDefaultPort);
  if (!HostOk(i.host)) return Drop(Reason::kPrivateOrLocalHost);
  SV labels = i.host;
  size_t jwt_run = 0;
  while (!labels.empty()) {
    const SV lbl = Take(labels, ".");
    if (CredentialValue(lbl)) return Drop(Reason::kCredentialParamOrFragment);
    jwt_run = (jwt_run == 0) ? (lbl.starts_with("eyj") && lbl.size() >= 8 ? 1 : 0)
                             : (lbl.size() >= 8 ? jwt_run + 1 : 0);
    if (jwt_run >= 3) return Drop(Reason::kCredentialParamOrFragment);
  }
  if (i.path.size() > kMaxUrl || i.fragment.size() > kMaxUrl || i.query.size() > 64)
    return Drop(Reason::kTooLong);
  std::string decoded, key, value;
  if (!i.path.starts_with('/') || i.path.find_first_of("?# ") != SV::npos ||
      !Decode(i.path, decoded)) return Drop(Reason::kEncodedSeparatorOrControl);
  if (CredentialValue(decoded)) return Drop(Reason::kCredentialParamOrFragment);
  SV parts = decoded;
  while (!parts.empty()) {
    const SV part = Take(parts, "/");
    if (AnyOf(part, {".", ".."})) return Drop(Reason::kEncodedSeparatorOrControl);
    if (AnyOf(Folded(part), {"oauth", "oauth2", "auth", "authorize", "login", "log-in", "log_in",
        "logout", "signin", "sign-in", "sign_in", "signout", "sign-out", "sign_out", "sso",
        "saml", "oidc", "callback", "magic-link", "magic_link", "reset-password", "reset_password",
        "password-reset", "password_reset", "verify", "invite", "invitations"}))
      return Drop(Reason::kAuthPath);
  }
  if (!Decode(i.fragment, decoded)) return Drop(Reason::kEncodedSeparatorOrControl);
  if (CredentialAssignments(decoded) || CredentialValue(decoded))
    return Drop(Reason::kCredentialParamOrFragment);
  const bool cloud = i.host == "console.cloud.google.com";
  bool saw_project = false; std::string project;
  for (const auto& p : i.query) {
    if (p.key.size() > kMaxUrl || p.value.size() > kMaxUrl) return Drop(Reason::kTooLong);
    if (!Decode(p.key, key) || !Decode(p.value, value))
      return Drop(Reason::kEncodedSeparatorOrControl);
    if (CredentialKey(key) || CredentialValue(key) || CredentialValue(value) ||
        (value.find_first_of("=:") != std::string::npos && CredentialAssignments(value)))
      return Drop(Reason::kCredentialParamOrFragment);
    if (!cloud || Folded(key) != "project") continue;
    if (saw_project || value.size() < 6 || value.size() > 30 || !Lower(value.front()) ||
        value.back() == '-' ||
        !std::all_of(value.begin(), value.end(),
                      [](char c) { return Lower(c) || Digit(c) || c == '-'; }))
      return Drop(Reason::kCredentialParamOrFragment);
    saw_project = true;
    project = value;
  }
  for (SV host : {"accounts.google.com", "auth.openai.com", "login.microsoftonline.com",
      "login.live.com", "appleid.apple.com", "id.atlassian.com", "okta.com", "auth0.com"})
    if (SuffixHost(i.host, host)) return Drop(Reason::kAuthOrigin);
  const Segments s(i.path);
  const bool chat = AnyOf(i.host, {"chatgpt.com", "chat.openai.com"});
  const bool tier1 = (chat && ((s.count == 2 && s[0] == "c" && Id(s[1])) ||
      (s.count == 4 && s[0] == "g" && Id(s[1]) && s[2] == "c" && Id(s[3])))) ||
      (i.host == "claude.ai" && s.count == 2 && s[0] == "chat" && Id(s[1])) ||
      (i.host == "gemini.google.com" && ((s.count == 2 && s[0] == "app" && Id(s[1])) ||
       (s.count == 4 && s[0] == "u" && s[1].size() == 1 && Digit(s[1].front()) &&
        s[2] == "app" && Id(s[3])))) || (cloud && IsCloudPath(i.path, s));
  std::string host = chat ? "chatgpt.com" : i.host, path = i.path;
  const int tier = tier1 ? 1 : 2;
  if (!tier1) {
    if (context != PersistContext::kManualArchive) return Drop(Reason::kUnregisteredAutoHost);
    const bool registered_work =
        AnyOf(i.host, {"github.com", "docs.google.com", "notion.so", "www.notion.so"});
    if (chat || cloud || AnyOf(i.host, {"claude.ai", "gemini.google.com"}))
      return Drop(Reason::kUnregisteredTier2Path);
    path = WorkPath(i.host, i.path, s);
    if (path.empty() && registered_work) return Drop(Reason::kUnregisteredTier2Path);
    if (path.empty() && !allow_homepage_fallback) return Drop(Reason::kUnregisteredTier2Path);
    if (path.empty()) path = "/";
  }
  std::string url = "https://" + host + path;
  if (tier1 && cloud && saw_project) url += "?project=" + project;
  if (url.size() > kMaxUrl) return Drop(Reason::kTooLong);
  const bool query_same = tier1 && cloud && saw_project
      ? i.query.size() == 1 && i.query.front().key == "project" &&
            i.query.front().value == project
      : i.query.empty();
  return {host == i.host && path == i.path && i.port == -1 && query_same && i.fragment.empty()
              ? Action::kKeep : Action::kSanitized, Reason::kNone, tier, std::move(url)};
}
std::string SanitizeTitle(std::string_view s, size_t max_bytes) {
  std::string out; bool gap = false;
  while (!s.empty()) {
    const unsigned char lead = s.front();
    const size_t n = lead < 0x80 ? 1 : lead >= 0xC2 && lead <= 0xDF ? 2 :
        lead >= 0xE0 && lead <= 0xEF ? 3 : lead >= 0xF0 && lead <= 0xF4 ? 4 : 0;
    if (n == 0 || s.size() < n) { s.remove_prefix(1); continue; }
    uint32_t cp = lead & (0xFFu >> (n == 1 ? 0 : n + 1));
    bool valid = true;
    for (unsigned char c : s.substr(1, n - 1)) {
      valid &= (c & 0xC0) == 0x80;
      cp = (cp << 6) | (c & 0x3F);
    }
    if (!valid || (n == 2 && cp < 0x80) || (n == 3 && cp < 0x800) ||
        (n == 4 && cp < 0x10000) || (cp >= 0xD800 && cp <= 0xDFFF) || cp > 0x10FFFF) {
      s.remove_prefix(1); continue;
    }
    const SV rune = s.substr(0, n);
    s.remove_prefix(n);
    if (cp == ' ' || cp == '\t' || cp == '\n' || cp == '\r' || cp == 0x2028 || cp == 0x2029) {
      gap = !out.empty(); continue;
    }
    if (cp < 0x20 || (cp >= 0x7F && cp <= 0x9F) || cp == 0x200E || cp == 0x200F ||
        cp == 0x061C || (cp >= 0x202A && cp <= 0x202E) ||
        (cp >= 0x2066 && cp <= 0x2069)) continue;
    if (n + static_cast<size_t>(gap) > max_bytes - out.size()) break;
    if (gap) out.push_back(' ');
    out.append(rune); gap = false;
  }
  return out;
}
}  // namespace cairn
