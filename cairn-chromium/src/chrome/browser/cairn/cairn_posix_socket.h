// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_CAIRN_CAIRN_POSIX_SOCKET_H_
#define CHROME_BROWSER_CAIRN_CAIRN_POSIX_SOCKET_H_

#include <errno.h>
#include <fcntl.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <sys/un.h>
#include <unistd.h>

#include <optional>
#include <string>

namespace cairn::posix_socket {

namespace internal {

template <typename Op>
inline auto RetryInterrupted(Op op) {
  decltype(op()) result;
  do {
    result = op();
  } while (result == -1 && errno == EINTR);
  return result;
}

inline bool AddFlag(int fd, int get_cmd, int set_cmd, int flag) {
  const int flags = RetryInterrupted([&] { return fcntl(fd, get_cmd); });
  return flags >= 0 &&
         RetryInterrupted([&] { return fcntl(fd, set_cmd, flags | flag); }) == 0;
}

#ifdef __APPLE__
constexpr bool kMacOS = true;
#else
constexpr bool kMacOS = false;
#endif

}  // namespace internal

inline bool SetNonBlockingAndCloseOnExec(int fd) {
  if (!internal::AddFlag(fd, F_GETFD, F_SETFD, FD_CLOEXEC) ||
      !internal::AddFlag(fd, F_GETFL, F_SETFL, O_NONBLOCK)) {
    return false;
  }
#ifdef __APPLE__
  const int enabled = 1;
  return internal::RetryInterrupted([&] {
    return setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &enabled, sizeof(enabled));
  }) == 0;
#else
  return true;
#endif
}

#ifndef __linux__
namespace internal {

inline int ConfigureOrClose(int fd) {
  if (fd < 0 || SetNonBlockingAndCloseOnExec(fd))
    return fd;
  const int error = errno;
  close(fd);
  errno = error;
  return -1;
}

}  // namespace internal
#endif

inline int CreateNonBlockingUnixSocket() {
#ifdef __linux__
  return internal::RetryInterrupted([] {
    return socket(AF_UNIX, SOCK_STREAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0);
  });
#else
  return internal::ConfigureOrClose(internal::RetryInterrupted(
      [] { return socket(AF_UNIX, SOCK_STREAM, 0); }));
#endif
}

inline int AcceptNonBlockingUnixClient(int listen_fd) {
#ifdef __linux__
  return internal::RetryInterrupted([&] {
    return accept4(listen_fd, nullptr, nullptr, SOCK_NONBLOCK | SOCK_CLOEXEC);
  });
#else
  return internal::ConfigureOrClose(internal::RetryInterrupted(
      [&] { return accept(listen_fd, nullptr, nullptr); }));
#endif
}

inline bool VerifyPeerSameUid(int client_fd, uid_t expected_uid) {
#ifdef __APPLE__
  uid_t uid;
  gid_t gid;
  return getpeereid(client_fd, &uid, &gid) == 0 && uid == expected_uid;
#elif defined(__linux__)
  struct ucred cred {};
  socklen_t len = sizeof(cred);
  return getsockopt(client_fd, SOL_SOCKET, SO_PEERCRED, &cred, &len) == 0 &&
         len == sizeof(cred) && cred.uid == expected_uid;
#else
  (void)client_fd;
  (void)expected_uid;
  return false;
#endif
}

// On macOS use only descriptors configured with SO_NOSIGPIPE above.
inline ssize_t WriteNoSigpipe(int fd, const void* data, size_t len) {
#ifdef __APPLE__
  return internal::RetryInterrupted([&] { return write(fd, data, len); });
#elif defined(__linux__)
  return internal::RetryInterrupted(
      [&] { return send(fd, data, len, MSG_NOSIGNAL); });
#else
  (void)fd;
  (void)data;
  (void)len;
  errno = ENOTSUP;
  return -1;
#endif
}

inline std::optional<std::string> ResolveDefaultCdpSocketPath(
    const char* flag_path,
    const char* env_socket,
    const char* xdg_runtime_dir,
    const char* tmpdir,
    const char* home_dir,
    bool is_macos = internal::kMacOS) {
  std::string path;
  if (flag_path && *flag_path) {
    path = flag_path;
  } else if (env_socket && *env_socket) {
    path = env_socket;
  } else {
    const char* dir = xdg_runtime_dir;
    const char* suffix = "cairn-cdp.sock";
    if (!dir || !*dir) {
      if (!is_macos)
        return std::nullopt;
      dir = tmpdir;
      if (!dir || !*dir) {
        dir = home_dir;
        suffix = "Library/Caches/cairn/cairn-cdp.sock";
      }
    }
    if (!dir || !*dir)
      return std::nullopt;
    path = dir;
    if (path.back() != '/')
      path += '/';
    path += suffix;
  }
  const size_t capacity = is_macos == internal::kMacOS
                              ? sizeof(sockaddr_un::sun_path)
                              : (is_macos ? 104 : 108);
  if (path.size() >= capacity)
    return std::nullopt;
  return path;
}

}  // namespace cairn::posix_socket

#endif  // CHROME_BROWSER_CAIRN_CAIRN_POSIX_SOCKET_H_
