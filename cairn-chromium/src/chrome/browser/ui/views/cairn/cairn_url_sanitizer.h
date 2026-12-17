// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.
#ifndef CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_URL_SANITIZER_H_
#define CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_URL_SANITIZER_H_
#include <cstddef>
#include <string>
#include <string_view>
#include <vector>
namespace cairn {
enum class PersistContext { kAutoSpaceBackup, kAutoArchive, kManualArchive };
enum class UrlPolicyAction { kKeep, kSanitized, kDrop };
enum class UrlDropReason {
  kNone, kNonHttps, kHasUserinfo, kNonDefaultPort, kPrivateOrLocalHost,
  kEncodedSeparatorOrControl, kTooLong, kAuthOrigin, kAuthPath,
  kCredentialParamOrFragment, kUnregisteredAutoHost, kUnregisteredTier2Path,
};
struct QueryParam { std::string key; std::string value; };
// Pass canonical GURL host/path and individual query pairs (not a whole URL).
// Reject failed parses; preserve raw gate evidence, empty fields and duplicate pairs.
struct ParsedUrlInput {
  std::string scheme;
  std::string host;
  int port = -1;
  bool has_userinfo = false;
  std::string path;
  std::vector<QueryParam> query;
  std::string fragment;
};
struct UrlSanitizeResult {
  UrlPolicyAction action = UrlPolicyAction::kDrop;
  UrlDropReason reason = UrlDropReason::kNone;
  int tier = 0;
  std::string canonical_url;
};
UrlSanitizeResult SanitizeUrlForPersistence(const ParsedUrlInput& input,
    PersistContext context, bool allow_homepage_fallback = false);
std::string SanitizeTitle(std::string_view raw_title, size_t max_bytes = 128);
}  // namespace cairn
#endif  // CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_URL_SANITIZER_H_
