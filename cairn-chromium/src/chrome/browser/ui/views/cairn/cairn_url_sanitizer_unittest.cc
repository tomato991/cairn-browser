// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#include "chrome/browser/ui/views/cairn/cairn_url_sanitizer.h"
#include <array>
#include <cstdint>
#include <cstdlib>
#include <iostream>
namespace {
using namespace cairn;
using C = PersistContext;
using A = UrlPolicyAction;
using R = UrlDropReason;
using SV = std::string_view;
void Check(bool cond, const char* msg, int line) {
  if (!cond) {
    std::cerr << "FAIL line " << line << ": " << msg << "\n";
    std::exit(1);
  }
}
#define CHECK(expr) Check((expr), #expr, __LINE__)
ParsedUrlInput Url(SV host, SV path) {
  return {"https", std::string(host), -1, false, std::string(path), {}, {}};
}
// Test-only parser for the constrained canonical output, not production URLs.
ParsedUrlInput Reparse(SV url) {
  CHECK(url.starts_with("https://"));
  url.remove_prefix(8);
  const auto slash = url.find('/');
  CHECK(slash != SV::npos);
  const auto qm = url.find('?');
  auto out = Url(url.substr(0, slash), url.substr(slash, qm == SV::npos ? qm : qm - slash));
  if (qm != SV::npos) {
    const SV query = url.substr(qm + 1);
    CHECK(query.starts_with("project=") && query.find('&') == SV::npos);
    out.query.push_back({"project", std::string(query.substr(8))});
  }
  return out;
}
}  // namespace
int main() {
  const std::array native{Url("chatgpt.com", "/c/abcd1234"),
      Url("chat.openai.com", "/g/group123/c/abcd1234"), Url("claude.ai", "/chat/abcd1234"),
      Url("gemini.google.com", "/app/abcd1234"), Url("gemini.google.com", "/u/1/app/abcd1234"),
      Url("console.cloud.google.com", "/compute/instances")};
  const std::array work{Url("github.com", "/owner/repo"), Url("github.com", "/owner/repo/pull/4"),
      Url("docs.google.com", "/document/d/abcd1234/edit"),
      Url("docs.google.com", "/spreadsheets/d/abcd1234"),
      Url("docs.google.com", "/presentation/d/abcd1234/edit"),
      Url("www.notion.so", "/Team-12345678123456781234567812345678")};
  for (const auto& u : native) for (C c : {C::kAutoArchive, C::kAutoSpaceBackup, C::kManualArchive})
    CHECK(SanitizeUrlForPersistence(u, c).tier == 1);
  for (const auto& u : work) {
    CHECK(SanitizeUrlForPersistence(u, C::kManualArchive).tier == 2);
    CHECK(SanitizeUrlForPersistence(u, C::kAutoArchive).reason == R::kUnregisteredAutoHost);
  }
  auto cloud = native.back();
  cloud.query = {{"project", "testing-123"}, {"utm_source", "mail"}};
  CHECK(SanitizeUrlForPersistence(cloud, C::kAutoArchive).canonical_url ==
      "https://console.cloud.google.com/compute/instances?project=testing-123");
  cloud.query.push_back({"PrOjEcT", "testing-456"});
  CHECK(SanitizeUrlForPersistence(cloud, C::kAutoArchive).action == A::kDrop);
  auto bad_proj = native.back();
  bad_proj.query = {{"project", "short"}};
  CHECK(SanitizeUrlForPersistence(bad_proj, C::kAutoArchive).action == A::kDrop);
  bad_proj.query = {{"project", "bad-end-"}};
  CHECK(SanitizeUrlForPersistence(bad_proj, C::kAutoArchive).action == A::kDrop);
  CHECK(SanitizeUrlForPersistence(Url("accounts.google.com", "/"), C::kManualArchive, true)
      .reason == R::kAuthOrigin);
  CHECK(SanitizeUrlForPersistence(Url("example.org", "/docs/%61uth"), C::kManualArchive, true)
      .reason == R::kAuthPath);
  for (SV host : {"localhost", "x.local", "localhost.localdomain", "a.lan", "b.corp",
      "c.intranet", "d.private", "e.alt", "x.internal", "y.localhost", "z.home.arpa",
      "127.0.0.1", "10.0.0.1", "172.18.0.1", "192.168.0.1", "169.254.1.1", "100.64.0.1",
      "0.1.2.3", "2130706433", "0177.0.0.1", "0x7f.0.0.1", "[::1]", "[::ffff:127.0.0.1]",
      "0.0.0.0", "example.org."})
    CHECK(SanitizeUrlForPersistence(Url(host, "/"), C::kManualArchive, true).action == A::kDrop);
  for (SV path : {"/settings/tokens", "/password_reset/abc123", "/invitations/tok999",
      "/redeem/tok999", "/session/sess123"})
    CHECK(SanitizeUrlForPersistence(Url("github.com", path), C::kManualArchive, true).action == A::kDrop);
  CHECK(SanitizeUrlForPersistence(Url("sk-secret.example.org", "/"), C::kManualArchive, true).action == A::kDrop);
  CHECK(SanitizeUrlForPersistence(Url("eyjheader12.eyjpayload12.signature12.example.org", "/"),
      C::kManualArchive, true).action == A::kDrop);
  CHECK(SanitizeUrlForPersistence(Url("example.org", "/r/sk-live-secret"),
      C::kManualArchive, true).action == A::kDrop);
  CHECK(SanitizeUrlForPersistence(Url("www.notion.so", "/sk-secret/Page-12345678123456781234567812345678"),
      C::kManualArchive, true).action == A::kDrop);
  for (QueryParam q : std::array<QueryParam, 9>{{
      {"AWSAccessKeyId", "x"}, {"user_password", "x"}, {"oauth_verifier", "x"},
      {"SAMLResponse", "x"}, {"access_tokens", "x"}, {"q", "a=1,token=xyz"},
      {"data", "{\"access_token\":\"secret\"}"}, {"v", "v1.sk-proj-abc"},
      {"h", "Bearer opaque123"}}}) {
    auto u = Url("github.com", "/owner/repo");
    u.query = {q};
    CHECK(SanitizeUrlForPersistence(u, C::kManualArchive, true).action == A::kDrop);
  }
  const auto unknown = Url("example.org", "/unchecked");
  CHECK(SanitizeUrlForPersistence(unknown, C::kManualArchive).action == A::kDrop);
  CHECK(SanitizeUrlForPersistence(unknown, C::kManualArchive, true).action == A::kSanitized);
  CHECK(SanitizeUrlForPersistence(unknown, C::kManualArchive, true).canonical_url == "https://example.org/");
  CHECK(SanitizeUrlForPersistence(Url("example.org", "/"), C::kManualArchive, true).action == A::kKeep);
  CHECK(SanitizeUrlForPersistence(Url("console.cloud.google.com", "/welcomeevil"),
      C::kAutoArchive).action == A::kDrop);
  for (SV tail : {"issues/1", "discussions/2", "commit/beef", "releases/tag/v1.0"})
    CHECK(SanitizeUrlForPersistence(Url("github.com", "/owner/repo/" + std::string(tail)),
        C::kManualArchive).tier == 2);
  CHECK(SanitizeTitle(" \tA\xE2\x80\xAE \n\xE4\xB8\xAD\xC2\x85\xE2\x80\xA8Z ") == "A \xE4\xB8\xAD Z");
  CHECK(SanitizeTitle("A\xF0\x9F\x8C\x8D", 4) == "A");
  CHECK(SanitizeTitle("\xC0\xAF" "B\xED\xA0\x80\xE2\x81\xA6") == "B");
  uint32_t rng = 0x37B12ADD;
  for (int j = 0; j < 10000; ++j) {
    rng ^= rng << 13; rng ^= rng >> 17; rng ^= rng << 5;
    auto u = rng & 1u ? native[(rng >> 1) % native.size()] : work[(rng >> 1) % work.size()];
    u.query.push_back({"utm_medium", std::to_string(rng)});
    const auto mutation = (rng >> 9) % 9;
    switch (mutation) {
      case 0: u.query.push_back({"%61ccess_token", "x"}); break;
      case 1: u.fragment = "section&cache=ghp_xxxx"; break;
      case 2: u.path += "/%2Fbad"; break;
      case 3: u.host += "/else"; break;
      case 4: u.has_userinfo = true; break;
      case 5: u.port = 444; break;
      case 6: u.fragment = "anchor"; break;
      case 7: u.query.push_back({"inner", "ok%26sig%3Dhidden"}); break;
      case 8: u.fragment = "next?session=x"; break;
    }
    const auto result = SanitizeUrlForPersistence(u, C::kManualArchive, true);
    if (mutation != 6) { CHECK(result.action == A::kDrop && result.canonical_url.empty()); continue; }
    CHECK(result.action != A::kDrop && result.canonical_url.size() <= 2048);
    const auto again = SanitizeUrlForPersistence(Reparse(result.canonical_url), C::kManualArchive, true);
    CHECK(again.action != A::kDrop && again.canonical_url == result.canonical_url && again.tier == result.tier);
  }
  std::cout << "PASS: 10000 policy cases\n";
}
