// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/cairn/cairn_auth_firewall.h"

#include <cctype>
#include <cstdint>
#include <string>
#include <string_view>
#include <vector>

namespace cairn {
namespace {

constexpr size_t kMaxJsonDepth = 64;

enum class JsonIdKind {
  kNone,
  kRawNumber,
  kString,
  kNull,
};

struct ParsedEnvelope {
  bool valid = false;
  JsonIdKind id_kind = JsonIdKind::kNone;
  std::string id_raw;
  bool has_method = false;
  std::string method;
  std::optional<std::string> session_id;
  std::optional<std::string> params_session_id;
  std::optional<std::string> params_target_id;
  std::optional<std::string> params_message;
  std::optional<std::string> target_info_id;
  std::optional<std::string> target_info_url;
};

bool IsWhitespace(char c) {
  return c == ' ' || c == '\t' || c == '\r' || c == '\n';
}

char ToLowerAscii(char c) {
  return static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
}

bool ParseHex4At(std::string_view input, size_t& pos, uint32_t& out) {
  if (pos + 4 > input.size()) {
    return false;
  }
  uint32_t code = 0;
  for (size_t i = 0; i < 4; ++i) {
    char h = input[pos + i];
    code <<= 4;
    if (h >= '0' && h <= '9') {
      code |= static_cast<uint32_t>(h - '0');
    } else if (h >= 'a' && h <= 'f') {
      code |= static_cast<uint32_t>(h - 'a' + 10);
    } else if (h >= 'A' && h <= 'F') {
      code |= static_cast<uint32_t>(h - 'A' + 10);
    } else {
      return false;
    }
  }
  pos += 4;
  out = code;
  return true;
}

void AppendUtf8(uint32_t cp, std::string& out) {
  if (cp <= 0x7F) {
    out.push_back(static_cast<char>(cp));
  } else if (cp <= 0x7FF) {
    out.push_back(static_cast<char>(0xC0 | (cp >> 6)));
    out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
  } else if (cp <= 0xFFFF) {
    out.push_back(static_cast<char>(0xE0 | (cp >> 12)));
    out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
    out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
  } else if (cp <= 0x10FFFF) {
    out.push_back(static_cast<char>(0xF0 | (cp >> 18)));
    out.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
    out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
    out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
  } else {
    AppendUtf8(0xFFFD, out);
  }
}

bool StartsWithIgnoreCase(std::string_view s, std::string_view prefix) {
  if (s.size() < prefix.size()) {
    return false;
  }
  for (size_t i = 0; i < prefix.size(); ++i) {
    if (ToLowerAscii(s[i]) != ToLowerAscii(prefix[i])) {
      return false;
    }
  }
  return true;
}

void AppendJsonEscapedString(std::string_view input, std::string& out) {
  out.push_back('"');
  for (unsigned char uc : input) {
    switch (uc) {
      case '"':
        out += "\\\"";
        break;
      case '\\':
        out += "\\\\";
        break;
      case '\b':
        out += "\\b";
        break;
      case '\f':
        out += "\\f";
        break;
      case '\n':
        out += "\\n";
        break;
      case '\r':
        out += "\\r";
        break;
      case '\t':
        out += "\\t";
        break;
      default:
        if (uc < 0x20) {
          static constexpr char kHex[] = "0123456789abcdef";
          out += "\\u00";
          out.push_back(kHex[(uc >> 4) & 0x0f]);
          out.push_back(kHex[uc & 0x0f]);
        } else {
          out.push_back(static_cast<char>(uc));
        }
        break;
    }
  }
  out.push_back('"');
}

class JsonScanner {
 public:
  explicit JsonScanner(std::string_view input) : input_(input) {}

  bool ParseTopLevelObject(ParsedEnvelope& out) {
    SkipWs();
    if (!Consume('{')) {
      return false;
    }
    SkipWs();
    if (Consume('}')) {
      SkipWs();
      return pos_ == input_.size();
    }

    while (true) {
      SkipWs();
      std::string key;
      if (!ParseString(key)) {
        return false;
      }
      SkipWs();
      if (!Consume(':')) {
        return false;
      }
      SkipWs();
      if (!ParseTopLevelField(key, out)) {
        return false;
      }
      SkipWs();
      if (Consume(',')) {
        continue;
      }
      if (Consume('}')) {
        break;
      }
      return false;
    }

    SkipWs();
    return pos_ == input_.size();
  }

 private:
  void SkipWs() {
    while (pos_ < input_.size() && IsWhitespace(input_[pos_])) {
      ++pos_;
    }
  }

  bool Consume(char expected) {
    if (pos_ < input_.size() && input_[pos_] == expected) {
      ++pos_;
      return true;
    }
    return false;
  }

  // Decodes basic escapes and validates JSON string syntax.
  bool ParseString(std::string& out) {
    if (!Consume('"')) {
      return false;
    }
    out.clear();
    while (pos_ < input_.size()) {
      unsigned char uc = static_cast<unsigned char>(input_[pos_++]);
      if (uc == '"') {
        return true;
      }
      if (uc < 0x20) {
        return false;
      }
      if (uc != '\\') {
        out.push_back(static_cast<char>(uc));
        continue;
      }
      if (pos_ >= input_.size()) {
        return false;
      }
      char esc = input_[pos_++];
      switch (esc) {
        case '"':
        case '\\':
        case '/':
          out.push_back(esc);
          break;
        case 'b':
          out.push_back('\b');
          break;
        case 'f':
          out.push_back('\f');
          break;
        case 'n':
          out.push_back('\n');
          break;
        case 'r':
          out.push_back('\r');
          break;
        case 't':
          out.push_back('\t');
          break;
        case 'u': {
          uint32_t code = 0;
          if (!ParseHex4At(input_, pos_, code)) {
            return false;
          }
          if (code >= 0xD800 && code <= 0xDBFF) {
            if (pos_ + 2 <= input_.size() && input_[pos_] == '\\' &&
                input_[pos_ + 1] == 'u') {
              size_t next_pos = pos_ + 2;
              uint32_t low = 0;
              if (ParseHex4At(input_, next_pos, low) && low >= 0xDC00 &&
                  low <= 0xDFFF) {
                pos_ = next_pos;
                uint32_t cp =
                    0x10000 + (((code - 0xD800) << 10) | (low - 0xDC00));
                AppendUtf8(cp, out);
              } else {
                AppendUtf8(0xFFFD, out);
              }
            } else {
              AppendUtf8(0xFFFD, out);
            }
          } else if (code >= 0xDC00 && code <= 0xDFFF) {
            AppendUtf8(0xFFFD, out);
          } else {
            AppendUtf8(code, out);
          }
          break;
        }
        default:
          return false;
      }
    }
    return false;
  }

  bool ParseNumber(std::string_view* raw_out) {
    size_t start = pos_;
    if (pos_ < input_.size() && input_[pos_] == '-') {
      ++pos_;
    }
    if (pos_ >= input_.size()) {
      return false;
    }
    if (input_[pos_] == '0') {
      ++pos_;
    } else if (input_[pos_] >= '1' && input_[pos_] <= '9') {
      while (pos_ < input_.size() &&
             std::isdigit(static_cast<unsigned char>(input_[pos_]))) {
        ++pos_;
      }
    } else {
      return false;
    }
    if (pos_ < input_.size() && input_[pos_] == '.') {
      ++pos_;
      if (pos_ >= input_.size() ||
          !std::isdigit(static_cast<unsigned char>(input_[pos_]))) {
        return false;
      }
      while (pos_ < input_.size() &&
             std::isdigit(static_cast<unsigned char>(input_[pos_]))) {
        ++pos_;
      }
    }
    if (pos_ < input_.size() && (input_[pos_] == 'e' || input_[pos_] == 'E')) {
      ++pos_;
      if (pos_ < input_.size() &&
          (input_[pos_] == '+' || input_[pos_] == '-')) {
        ++pos_;
      }
      if (pos_ >= input_.size() ||
          !std::isdigit(static_cast<unsigned char>(input_[pos_]))) {
        return false;
      }
      while (pos_ < input_.size() &&
             std::isdigit(static_cast<unsigned char>(input_[pos_]))) {
        ++pos_;
      }
    }
    if (raw_out) {
      *raw_out = input_.substr(start, pos_ - start);
    }
    return true;
  }

  bool ConsumeLiteral(std::string_view lit) {
    if (input_.substr(pos_, lit.size()) == lit) {
      pos_ += lit.size();
      return true;
    }
    return false;
  }

  bool SkipValue(size_t depth) {
    if (depth > kMaxJsonDepth) {
      return false;
    }
    SkipWs();
    if (pos_ >= input_.size()) {
      return false;
    }
    char c = input_[pos_];
    if (c == '"') {
      std::string dummy;
      return ParseString(dummy);
    }
    if (c == '{') {
      ++pos_;
      SkipWs();
      if (Consume('}')) {
        return true;
      }
      while (true) {
        SkipWs();
        std::string dummy_key;
        if (!ParseString(dummy_key)) {
          return false;
        }
        SkipWs();
        if (!Consume(':')) {
          return false;
        }
        if (!SkipValue(depth + 1)) {
          return false;
        }
        SkipWs();
        if (Consume(',')) {
          continue;
        }
        return Consume('}');
      }
    }
    if (c == '[') {
      ++pos_;
      SkipWs();
      if (Consume(']')) {
        return true;
      }
      while (true) {
        if (!SkipValue(depth + 1)) {
          return false;
        }
        SkipWs();
        if (Consume(',')) {
          continue;
        }
        return Consume(']');
      }
    }
    if (c == 't') {
      return ConsumeLiteral("true");
    }
    if (c == 'f') {
      return ConsumeLiteral("false");
    }
    if (c == 'n') {
      return ConsumeLiteral("null");
    }
    if (c == '-' || (c >= '0' && c <= '9')) {
      return ParseNumber(nullptr);
    }
    return false;
  }

  bool ParseTargetInfoObject(ParsedEnvelope& out, size_t depth) {
    if (depth > kMaxJsonDepth || !Consume('{')) {
      return false;
    }
    SkipWs();
    if (Consume('}')) {
      return true;
    }
    while (true) {
      SkipWs();
      std::string key;
      if (!ParseString(key)) {
        return false;
      }
      SkipWs();
      if (!Consume(':')) {
        return false;
      }
      SkipWs();
      if (key == "targetId" && pos_ < input_.size() && input_[pos_] == '"') {
        std::string val;
        if (!ParseString(val)) {
          return false;
        }
        out.target_info_id = std::move(val);
      } else if (key == "url" && pos_ < input_.size() && input_[pos_] == '"') {
        std::string val;
        if (!ParseString(val)) {
          return false;
        }
        out.target_info_url = std::move(val);
      } else if (!SkipValue(depth + 1)) {
        return false;
      }
      SkipWs();
      if (Consume(',')) {
        continue;
      }
      return Consume('}');
    }
  }

  bool ParseParamsObject(ParsedEnvelope& out, size_t depth) {
    if (depth > kMaxJsonDepth || !Consume('{')) {
      return false;
    }
    SkipWs();
    if (Consume('}')) {
      return true;
    }
    while (true) {
      SkipWs();
      std::string key;
      if (!ParseString(key)) {
        return false;
      }
      SkipWs();
      if (!Consume(':')) {
        return false;
      }
      SkipWs();
      if (key == "sessionId" && pos_ < input_.size() && input_[pos_] == '"') {
        std::string val;
        if (!ParseString(val)) {
          return false;
        }
        out.params_session_id = std::move(val);
      } else if (key == "targetId" && pos_ < input_.size() &&
                 input_[pos_] == '"') {
        std::string val;
        if (!ParseString(val)) {
          return false;
        }
        out.params_target_id = std::move(val);
      } else if (key == "message" && pos_ < input_.size() &&
                 input_[pos_] == '"') {
        std::string val;
        if (!ParseString(val)) {
          return false;
        }
        out.params_message = std::move(val);
      } else if (key == "targetInfo" && pos_ < input_.size() &&
                 input_[pos_] == '{') {
        if (!ParseTargetInfoObject(out, depth + 1)) {
          return false;
        }
      } else if (!SkipValue(depth + 1)) {
        return false;
      }
      SkipWs();
      if (Consume(',')) {
        continue;
      }
      return Consume('}');
    }
  }

  bool ParseTopLevelField(std::string_view key, ParsedEnvelope& out) {
    if (pos_ >= input_.size()) {
      return false;
    }
    if (key == "id") {
      char c = input_[pos_];
      if (c == '"') {
        std::string decoded;
        if (!ParseString(decoded)) {
          return false;
        }
        out.id_kind = JsonIdKind::kString;
        out.id_raw = std::move(decoded);
        return true;
      }
      if (c == '-' || (c >= '0' && c <= '9')) {
        std::string_view raw_num;
        if (!ParseNumber(&raw_num)) {
          return false;
        }
        out.id_kind = JsonIdKind::kRawNumber;
        out.id_raw = std::string(raw_num);
        return true;
      }
      if (c == 'n' && ConsumeLiteral("null")) {
        out.id_kind = JsonIdKind::kNull;
        out.id_raw = "null";
        return true;
      }
      return false;
    }

    if (key == "method") {
      if (input_[pos_] != '"') {
        return false;
      }
      out.has_method = true;
      return ParseString(out.method);
    }

    if (key == "sessionId") {
      if (input_[pos_] == '"') {
        std::string val;
        if (!ParseString(val)) {
          return false;
        }
        out.session_id = std::move(val);
        return true;
      }
      if (input_[pos_] == 'n' && ConsumeLiteral("null")) {
        out.session_id.reset();
        return true;
      }
      return false;
    }

    if (key == "params" && input_[pos_] == '{') {
      return ParseParamsObject(out, 1);
    }

    return SkipValue(1);
  }

  std::string_view input_;
  size_t pos_ = 0;
};

ParsedEnvelope ParseEnvelope(std::string_view json) {
  ParsedEnvelope env;
  JsonScanner scanner(json);
  env.valid = scanner.ParseTopLevelObject(env);
  return env;
}

std::string FormatDenial(const ParsedEnvelope& env,
                         const std::optional<std::string>& session_id) {
  std::string out = "{\"id\":";
  switch (env.id_kind) {
    case JsonIdKind::kRawNumber:
      out += env.id_raw;
      break;
    case JsonIdKind::kString:
      AppendJsonEscapedString(env.id_raw, out);
      break;
    case JsonIdKind::kNull:
    case JsonIdKind::kNone:
      out += "null";
      break;
  }
  if (session_id.has_value() && !session_id->empty()) {
    out += ",\"sessionId\":";
    AppendJsonEscapedString(*session_id, out);
  }
  out +=
      ",\"error\":{\"code\":-32000,\"message\":\"CAIRN_FIREWALL_DENIED\"}}";
  return out;
}

bool IsUnconditionallyBlockedMethod(std::string_view method) {
  return method == "Network.getAllCookies" || method == "Network.getCookies" ||
         method == "Storage.getCookies";
}

bool IsOriginGatedMethod(std::string_view method) {
  return method == "Page.addScriptToEvaluateOnNewDocument" ||
         method == "Runtime.evaluate" || method == "Runtime.callFunctionOn";
}

bool MatchesDomainOrSubdomain(std::string_view host, std::string_view domain) {
  if (host == domain) {
    return true;
  }
  if (host.size() <= domain.size() + 1) {
    return false;
  }
  return host[host.size() - domain.size() - 1] == '.' &&
         host.ends_with(domain);
}

bool MatchesPathPrefix(std::string_view path, std::string_view prefix) {
  if (path == prefix) {
    return true;
  }
  return path.size() > prefix.size() && path.starts_with(prefix) &&
         path[prefix.size()] == '/';
}

std::string_view TrimAsciiWhitespace(std::string_view s) {
  while (!s.empty() && IsWhitespace(s.front())) {
    s.remove_prefix(1);
  }
  while (!s.empty() && IsWhitespace(s.back())) {
    s.remove_suffix(1);
  }
  return s;
}

}  // namespace

// static
bool CairnAuthFirewall::IsAuthOriginUrl(std::string_view url) {
  std::string_view rest = TrimAsciiWhitespace(url);
  if (rest.empty()) {
    return false;
  }

  // Unwrap nested wrapper schemes (e.g. blob:https://accounts.google.com/...).
  if (StartsWithIgnoreCase(rest, "blob:") ||
      StartsWithIgnoreCase(rest, "filesystem:")) {
    size_t colon = rest.find(':');
    rest = rest.substr(colon + 1);
  }

  size_t scheme_sep = rest.find("://");
  if (scheme_sep != std::string_view::npos) {
    std::string scheme;
    scheme.reserve(scheme_sep);
    for (char c : rest.substr(0, scheme_sep)) {
      scheme.push_back(ToLowerAscii(c));
    }
    if (scheme != "http" && scheme != "https" && scheme != "ws" &&
        scheme != "wss") {
      return false;
    }
    rest = rest.substr(scheme_sep + 3);
  } else {
    // Non-hierarchical schemes like about:blank, data:..., chrome:...
    size_t first_slash = rest.find('/');
    size_t first_colon = rest.find(':');
    if (first_colon != std::string_view::npos &&
        (first_slash == std::string_view::npos || first_colon < first_slash)) {
      return false;
    }
  }

  size_t path_pos = rest.find_first_of("/?#");
  std::string_view authority =
      (path_pos == std::string_view::npos) ? rest : rest.substr(0, path_pos);
  std::string_view path_and_more =
      (path_pos == std::string_view::npos) ? std::string_view()
                                           : rest.substr(path_pos);

  // Strip userinfo (user:pass@host) so @ spoofing cannot bypass host match.
  size_t at_pos = authority.rfind('@');
  if (at_pos != std::string_view::npos) {
    authority = authority.substr(at_pos + 1);
  }

  std::string_view host_view = authority;
  if (!host_view.empty() && host_view.front() == '[') {
    size_t close_bracket = host_view.find(']');
    if (close_bracket == std::string_view::npos) {
      return false;
    }
    host_view = host_view.substr(0, close_bracket + 1);
  } else {
    size_t port_pos = host_view.find(':');
    if (port_pos != std::string_view::npos) {
      host_view = host_view.substr(0, port_pos);
    }
  }

  std::string host;
  host.reserve(host_view.size());
  for (char c : host_view) {
    host.push_back(ToLowerAscii(c));
  }
  while (!host.empty() && host.back() == '.') {
    host.pop_back();
  }
  if (host.empty()) {
    return false;
  }

  static constexpr std::string_view kSensitiveDomains[] = {
      "accounts.google.com",
      "accounts.youtube.com",
      "myaccount.google.com",
      "login.microsoftonline.com",
      "appleid.apple.com",
  };
  for (std::string_view domain : kSensitiveDomains) {
    if (MatchesDomainOrSubdomain(host, domain)) {
      return true;
    }
  }

  if (host == "github.com") {
    size_t q_or_f = path_and_more.find_first_of("?#");
    std::string_view path = (q_or_f == std::string_view::npos)
                                ? path_and_more
                                : path_and_more.substr(0, q_or_f);
    if (MatchesPathPrefix(path, "/login") ||
        MatchesPathPrefix(path, "/sessions")) {
      return true;
    }
  }

  return false;
}

CairnAuthFirewall::Decision CairnAuthFirewall::EvaluateInbound(
    std::string_view frame_json) const {
  ParsedEnvelope env = ParseEnvelope(frame_json);
  if (!env.valid || !env.has_method || env.method.empty()) {
    return {Decision::Action::kMalformed, {}};
  }

  if (IsUnconditionallyBlockedMethod(env.method)) {
    return {Decision::Action::kDeny, FormatDenial(env, env.session_id)};
  }

  // Prevent legacy Target.sendMessageToTarget from smuggling blocked methods.
  if (env.method == "Target.sendMessageToTarget") {
    if (!env.params_message.has_value()) {
      return {Decision::Action::kMalformed, {}};
    }
    ParsedEnvelope inner = ParseEnvelope(*env.params_message);
    if (!inner.valid || !inner.has_method || inner.method.empty()) {
      return {Decision::Action::kMalformed, {}};
    }
    if (inner.method == "Target.sendMessageToTarget" ||
        IsUnconditionallyBlockedMethod(inner.method)) {
      return {Decision::Action::kDeny, FormatDenial(env, env.session_id)};
    }
    if (IsOriginGatedMethod(inner.method)) {
      const std::optional<std::string>& sid =
          inner.session_id.has_value() ? inner.session_id
                                       : env.params_session_id;
      std::optional<std::string> target_url;
      if (sid.has_value()) {
        target_url = GetTargetUrlForSession(*sid);
      } else if (env.params_target_id.has_value()) {
        auto it = target_urls_.find(*env.params_target_id);
        if (it != target_urls_.end()) {
          target_url = it->second;
        }
      }
      if (!target_url.has_value() || IsAuthOriginUrl(*target_url)) {
        return {Decision::Action::kDeny, FormatDenial(env, env.session_id)};
      }
    }
    return {Decision::Action::kAllow, {}};
  }

  if (IsOriginGatedMethod(env.method) && env.session_id.has_value()) {
    std::optional<std::string> target_url =
        GetTargetUrlForSession(*env.session_id);
    // Fail closed if sessionId is unknown or points to a sensitive auth origin.
    if (!target_url.has_value() || IsAuthOriginUrl(*target_url)) {
      return {Decision::Action::kDeny, FormatDenial(env, env.session_id)};
    }
  }

  return {Decision::Action::kAllow, {}};
}

void CairnAuthFirewall::ObserveOutbound(std::string_view frame_json) {
  ParsedEnvelope env = ParseEnvelope(frame_json);
  if (!env.valid || !env.has_method) {
    return;
  }

  if (env.method == "Target.attachedToTarget") {
    if (env.target_info_id.has_value()) {
      if (env.target_info_url.has_value()) {
        target_urls_[*env.target_info_id] = *env.target_info_url;
      }
      if (env.params_session_id.has_value()) {
        session_to_target_[*env.params_session_id] = *env.target_info_id;
      }
    }
  } else if (env.method == "Target.targetInfoChanged" ||
             env.method == "Target.targetCreated") {
    if (env.target_info_id.has_value() && env.target_info_url.has_value()) {
      target_urls_[*env.target_info_id] = *env.target_info_url;
    }
  } else if (env.method == "Target.detachedFromTarget") {
    if (env.params_session_id.has_value()) {
      session_to_target_.erase(*env.params_session_id);
    }
  } else if (env.method == "Target.targetDestroyed") {
    if (env.params_target_id.has_value()) {
      RemoveTarget(*env.params_target_id);
    }
  }
}

void CairnAuthFirewall::UpdateTargetUrl(std::string_view target_id,
                                        std::string_view url) {
  if (target_id.empty()) {
    return;
  }
  target_urls_[std::string(target_id)] = std::string(url);
}

void CairnAuthFirewall::RemoveTarget(std::string_view target_id) {
  if (target_id.empty()) {
    return;
  }
  target_urls_.erase(std::string(target_id));
  for (auto it = session_to_target_.begin(); it != session_to_target_.end();) {
    if (it->second == target_id) {
      it = session_to_target_.erase(it);
    } else {
      ++it;
    }
  }
}

void CairnAuthFirewall::ResetSessions() {
  session_to_target_.clear();
}

void CairnAuthFirewall::Reset() {
  session_to_target_.clear();
  target_urls_.clear();
}

std::optional<std::string> CairnAuthFirewall::GetTargetUrlForSession(
    std::string_view session_id) const {
  auto sit = session_to_target_.find(std::string(session_id));
  if (sit == session_to_target_.end()) {
    return std::nullopt;
  }
  auto uit = target_urls_.find(sit->second);
  if (uit == target_urls_.end()) {
    return std::nullopt;
  }
  return uit->second;
}

}  // namespace cairn
