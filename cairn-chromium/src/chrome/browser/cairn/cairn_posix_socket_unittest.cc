// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "cairn_posix_socket.h"

#include <signal.h>
#include <sys/un.h>

#include <cstdio>
#include <cstdlib>
#include <cstring>

namespace {

namespace ps = cairn::posix_socket;

#define REQUIRE(expr)                                                       \
  do {                                                                      \
    if (!(expr)) {                                                          \
      std::fprintf(stderr, "FAIL line %d: %s (errno=%d)\n", __LINE__, #expr, \
                   errno);                                                  \
      std::exit(1);                                                         \
    }                                                                       \
  } while (false)

void TestPaths() {
  using ps::ResolveDefaultCdpSocketPath;
  for (bool mac : {false, true}) {
    REQUIRE(ResolveDefaultCdpSocketPath("/flag", "/env", "/run", "/tmp", "/h",
                                        mac) == "/flag");
    REQUIRE(ResolveDefaultCdpSocketPath("", "/env", "/run", "/tmp", "/h",
                                        mac) == "/env");
    REQUIRE(ResolveDefaultCdpSocketPath(nullptr, "", "/run/", "/tmp", "/h",
                                        mac) == "/run/cairn-cdp.sock");
    REQUIRE(!ResolveDefaultCdpSocketPath("", nullptr, nullptr, "", "", mac));
    std::string path(mac ? 103 : 107, 'x');
    REQUIRE(ResolveDefaultCdpSocketPath(path.c_str(), "", "", "", "", mac) ==
            path);
    path.push_back('x');
    REQUIRE(!ResolveDefaultCdpSocketPath(path.c_str(), "/env", "", "", "", mac));
    REQUIRE(!ResolveDefaultCdpSocketPath("", path.c_str(), "/run", "", "", mac));
    REQUIRE(!ResolveDefaultCdpSocketPath("", "", path.c_str(), "/tmp", "", mac));
  }
  REQUIRE(!ResolveDefaultCdpSocketPath("", "", "", "/tmp", "/home", false));
  REQUIRE(ResolveDefaultCdpSocketPath("", "", "", "/tmp", "/home", true) ==
          "/tmp/cairn-cdp.sock");
  REQUIRE(ResolveDefaultCdpSocketPath("", "", "", nullptr, "/home/", true) ==
          "/home/Library/Caches/cairn/cairn-cdp.sock");
  auto native = ResolveDefaultCdpSocketPath("", "", "", "/tmp", "/home");
#ifdef __APPLE__
  REQUIRE(native == "/tmp/cairn-cdp.sock");
#else
  REQUIRE(!native);
#endif
  std::puts("PASS path precedence, platform defaults and sun_path limits");
}

void CheckSocket(int fd) {
  REQUIRE(fd >= 0);
  int flags = fcntl(fd, F_GETFD);
  REQUIRE(flags >= 0 && (flags & FD_CLOEXEC));
  flags = fcntl(fd, F_GETFL);
  REQUIRE(flags >= 0 && (flags & O_NONBLOCK));
#ifdef __APPLE__
  int enabled = 0;
  socklen_t len = sizeof(enabled);
  REQUIRE(getsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &enabled, &len) == 0);
  REQUIRE(enabled != 0);
#endif
}

void CheckFrame(int sender, int receiver) {
  constexpr char frame[] = "{\"id\":1}";
  char bytes[sizeof(frame)];
  REQUIRE(ps::WriteNoSigpipe(sender, frame, sizeof(frame)) ==
          static_cast<ssize_t>(sizeof(frame)));
  REQUIRE(recv(receiver, bytes, sizeof(bytes), MSG_WAITALL) ==
          static_cast<ssize_t>(sizeof(bytes)));
  REQUIRE(std::memcmp(frame, bytes, sizeof(frame)) == 0);
}

void TestSocketPair() {
  REQUIRE(!ps::SetNonBlockingAndCloseOnExec(-1));
  REQUIRE(!ps::VerifyPeerSameUid(-1, geteuid()));
  REQUIRE(ps::AcceptNonBlockingUnixClient(-1) == -1 && errno == EBADF);
  int fds[2];
  REQUIRE(socketpair(AF_UNIX, SOCK_STREAM, 0, fds) == 0);
  REQUIRE(ps::SetNonBlockingAndCloseOnExec(fds[0]));
  CheckSocket(fds[0]);
  REQUIRE(ps::VerifyPeerSameUid(fds[0], geteuid()));
  REQUIRE(!ps::VerifyPeerSameUid(fds[0], geteuid() + 1));
  CheckFrame(fds[0], fds[1]);
  REQUIRE(close(fds[1]) == 0);
  REQUIRE(ps::WriteNoSigpipe(fds[0], "x", 1) == -1 && errno == EPIPE);
  REQUIRE(close(fds[0]) == 0);
  std::puts("PASS socketpair flags, peer UID, NUL frame and EPIPE");
}

void TestListener() {
  const int listener = ps::CreateNonBlockingUnixSocket();
  if (listener == -1 && errno == EPERM) {
    REQUIRE(socket(AF_UNIX, SOCK_STREAM, 0) == -1 && errno == EPERM);
    std::puts("SKIP_BIND_EPERM: socket(AF_UNIX) denied before bind");
    return;
  }
  CheckSocket(listener);
  char dir[] = "/tmp/cairn-sock-XXXXXX";
  REQUIRE(mkdtemp(dir));
  auto path = ps::ResolveDefaultCdpSocketPath("", "", dir, "", "");
  REQUIRE(path);
  sockaddr_un addr{};
  addr.sun_family = AF_UNIX;
#ifdef __APPLE__
  addr.sun_len = sizeof(addr);
#endif
  std::memcpy(addr.sun_path, path->c_str(), path->size() + 1);
  const auto* address = reinterpret_cast<const sockaddr*>(&addr);
  const bool bound = bind(listener, address, sizeof(addr)) == 0;
  if (!bound || listen(listener, 1) != 0) {
    REQUIRE(errno == EPERM);
    std::puts("SKIP_BIND_EPERM");
  } else {
    REQUIRE(ps::AcceptNonBlockingUnixClient(listener) == -1);
    REQUIRE(errno == EAGAIN || errno == EWOULDBLOCK);
    const int client = socket(AF_UNIX, SOCK_STREAM, 0);
    REQUIRE(client >= 0);
    REQUIRE(connect(client, address, sizeof(addr)) == 0);
    const int peer = ps::AcceptNonBlockingUnixClient(listener);
    CheckSocket(peer);
    REQUIRE(ps::VerifyPeerSameUid(peer, geteuid()));
    REQUIRE(!ps::VerifyPeerSameUid(peer, geteuid() + 1));
    CheckFrame(peer, client);
    REQUIRE(close(peer) == 0);
    REQUIRE(close(client) == 0);
    std::puts("PASS bind/listen/connect/accept, flags, peer UID and NUL frame");
  }
  REQUIRE(close(listener) == 0);
  if (bound)
    REQUIRE(unlink(path->c_str()) == 0);
  REQUIRE(rmdir(dir) == 0);
}

}  // namespace

int main() {
  REQUIRE(signal(SIGPIPE, SIG_DFL) != SIG_ERR);
  TestPaths();
  TestSocketPair();
  TestListener();
  return 0;
}
