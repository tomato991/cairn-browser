// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/cairn/cairn_agent_host.h"

#include <errno.h>
#include <fcntl.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>

#include <algorithm>
#include <cstring>
#include <deque>
#include <optional>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "base/auto_reset.h"
#include "base/command_line.h"
#include "base/containers/span.h"
#include "base/environment.h"
#include "base/files/file_path.h"
#include "base/files/file_util.h"
#include "base/files/scoped_file.h"
#include "base/functional/bind.h"
#include "base/functional/callback_helpers.h"
#include "base/location.h"
#include "base/logging.h"
#include "base/message_loop/message_pump_for_io.h"
#include "base/message_loop/message_pump_type.h"
#include "base/posix/eintr_wrapper.h"
#include "base/task/current_thread.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/single_thread_task_runner.h"
#include "base/task/thread_pool.h"
#include "base/task/thread_pool/thread_pool_instance.h"
#include "base/threading/thread.h"
#include "build/build_config.h"
#include "chrome/browser/cairn/cairn_agent_tab_marker.h"
#include "chrome/browser/cairn/cairn_posix_socket.h"
#include "content/public/browser/browser_task_traits.h"
#include "content/public/browser/browser_thread.h"
#include "content/public/browser/web_contents.h"
#include "url/gurl.h"

namespace cairn {
namespace {

constexpr char kCdpSocketSwitch[] = "cairn-cdp-socket";
constexpr size_t kMaxFrameBytes = 100 * 1024 * 1024;
constexpr size_t kMaxOutboundQueueBytes = 64 * 1024 * 1024;
constexpr size_t kReadChunkBytes = 65536;

std::optional<base::FilePath> ResolveSocketPath() {
  const base::CommandLine* cmd = base::CommandLine::ForCurrentProcess();
  const base::FilePath flag =
      cmd ? cmd->GetSwitchValuePath(kCdpSocketSwitch) : base::FilePath();
  auto env = base::Environment::Create();
  const auto socket = env->GetVar("CAIRN_CDP_SOCKET");
  const auto runtime = env->GetVar("XDG_RUNTIME_DIR");
  const auto tmpdir = env->GetVar("TMPDIR");
  const auto home = env->GetVar("HOME");
  const auto path = posix_socket::ResolveDefaultCdpSocketPath(
      flag.value().c_str(), socket ? socket->c_str() : nullptr,
      runtime ? runtime->c_str() : nullptr, tmpdir ? tmpdir->c_str() : nullptr,
      home ? home->c_str() : nullptr);
  if (!path) {
    return std::nullopt;
  }
  return base::FilePath(*path);
}

}  // namespace

// Runs exclusively on the dedicated MessagePumpType::IO thread so socket I/O
// never blocks BrowserThread::UI.
class CairnAgentHost::SocketWorker : public base::MessagePumpForIO::FdWatcher {
 public:
  SocketWorker(
      base::FilePath socket_path,
      scoped_refptr<base::SingleThreadTaskRunner> ui_task_runner,
      base::WeakPtr<CairnAgentHost> host)
      : socket_path_(std::move(socket_path)),
        ui_task_runner_(std::move(ui_task_runner)),
        host_(std::move(host)) {}

  ~SocketWorker() override { StopListeningAndCleanup(); }

  void StopListeningAndCleanup() {
    listen_watcher_.StopWatchingFileDescriptor();
    CloseClient(/*notify_ui=*/false);
    listen_fd_.reset();
    if (owns_socket_) {
      unlink(socket_path_.value().c_str());
      owns_socket_ = false;
    }
    lock_fd_.reset();
  }

  SocketWorker(const SocketWorker&) = delete;
  SocketWorker& operator=(const SocketWorker&) = delete;

  void StartOnIoThread() {
    const std::string& raw_path = socket_path_.value();
    if (raw_path.empty() || raw_path.size() >= sizeof(sockaddr_un::sun_path)) {
      LOG(ERROR) << "Cairn CDP socket path invalid or exceeds sun_path limit: "
                 << raw_path;
      NotifyStartFailed();
      return;
    }

    if (!base::CreateDirectory(socket_path_.DirName())) {
      PLOG(WARNING) << "Failed to create directory for Cairn CDP socket "
                    << raw_path;
    }

    // Acquire non-blocking flock before touching the socket path so a second
    // browser process never unlinks an active orchestrator socket.
    std::string lock_path = raw_path + ".lock";
    lock_fd_.reset(HANDLE_EINTR(
        open(lock_path.c_str(), O_CREAT | O_RDWR | O_CLOEXEC, 0600)));
    if (!lock_fd_.is_valid()) {
      PLOG(WARNING) << "Failed to open Cairn CDP lockfile " << lock_path;
      NotifyStartFailed();
      return;
    }
    if (HANDLE_EINTR(flock(lock_fd_.get(), LOCK_EX | LOCK_NB)) != 0) {
      PLOG(WARNING) << "Cairn CDP socket lock held by another process: "
                    << lock_path;
      lock_fd_.reset();
      NotifyStartFailed();
      return;
    }

    if (unlink(raw_path.c_str()) != 0 && errno != ENOENT) {
      PLOG(WARNING) << "Failed to unlink stale Cairn CDP socket " << raw_path;
    }

    base::ScopedFD fd(posix_socket::CreateNonBlockingUnixSocket());
    if (!fd.is_valid()) {
      PLOG(ERROR) << "Failed to create AF_UNIX socket";
      lock_fd_.reset();
      NotifyStartFailed();
      return;
    }

    sockaddr_un addr{};
    addr.sun_family = AF_UNIX;
#if BUILDFLAG(IS_MAC)
    addr.sun_len = static_cast<unsigned char>(
        offsetof(sockaddr_un, sun_path) + raw_path.size() + 1);
#endif
    base::as_writable_byte_span(addr.sun_path)
        .copy_prefix_from(base::as_byte_span(raw_path));
    if (bind(fd.get(), reinterpret_cast<const sockaddr*>(&addr),
             sizeof(addr)) != 0) {
      PLOG(ERROR) << "Failed to bind Cairn CDP socket " << raw_path;
      lock_fd_.reset();
      NotifyStartFailed();
      return;
    }

    owns_socket_ = true;
    if (chmod(raw_path.c_str(), 0600) != 0) {
      PLOG(WARNING) << "Failed to chmod 0600 Cairn CDP socket " << raw_path;
    }
    if (listen(fd.get(), 4) != 0) {
      PLOG(ERROR) << "Failed to listen on Cairn CDP socket " << raw_path;
      unlink(raw_path.c_str());
      owns_socket_ = false;
      lock_fd_.reset();
      NotifyStartFailed();
      return;
    }

    listen_fd_ = std::move(fd);
    if (!base::CurrentIOThread::Get()->WatchFileDescriptor(
            listen_fd_.get(), /*persistent=*/true,
            base::MessagePumpForIO::WATCH_READ, &listen_watcher_, this)) {
      LOG(ERROR) << "Failed to watch Cairn CDP listening socket";
      listen_fd_.reset();
      unlink(raw_path.c_str());
      owns_socket_ = false;
      lock_fd_.reset();
      NotifyStartFailed();
    }
  }

  void SendFrame(uint64_t connection_id, std::string payload) {
    if (connection_id != current_connection_id_ || !client_fd_.is_valid()) {
      return;
    }
    payload.push_back('\0');
    if (payload.size() > kMaxOutboundQueueBytes ||
        tx_queued_bytes_ > kMaxOutboundQueueBytes - payload.size()) {
      LOG(ERROR) << "Cairn CDP outbound queue exceeded "
                 << kMaxOutboundQueueBytes << " bytes; disconnecting client";
      CloseClient(/*notify_ui=*/true);
      return;
    }
    tx_queued_bytes_ += payload.size();
    tx_queue_.push_back({std::move(payload), 0});
    FlushWrites();
  }

  void DisconnectClient(uint64_t connection_id) {
    if (connection_id == current_connection_id_ && client_fd_.is_valid()) {
      CloseClient(/*notify_ui=*/true);
    }
  }

 private:
  struct PendingWrite {
    std::string data;
    size_t offset = 0;
  };

  void OnFileCanReadWithoutBlocking(int fd) override {
    if (fd == listen_fd_.get()) {
      AcceptPendingClients();
      return;
    }
    if (fd == client_fd_.get()) {
      ReadFromClient();
    }
  }

  void OnFileCanWriteWithoutBlocking(int fd) override {
    if (fd == client_fd_.get()) {
      write_watch_armed_ = false;
      FlushWrites();
    }
  }

  void AcceptPendingClients() {
    while (listen_fd_.is_valid()) {
      base::ScopedFD accepted(
          posix_socket::AcceptNonBlockingUnixClient(listen_fd_.get()));
      if (!accepted.is_valid()) {
        if (errno == EAGAIN || errno == EWOULDBLOCK) {
          break;
        }
        PLOG(ERROR) << "Failed to accept Cairn CDP client";
        break;
      }

      if (!posix_socket::VerifyPeerSameUid(accepted.get(), geteuid())) {
        LOG(WARNING) << "Rejected Cairn CDP client with mismatched peer UID";
        continue;
      }

      // Single active client per socket: replace any prior connection cleanly.
      CloseClient(/*notify_ui=*/true);
      AdoptClient(std::move(accepted));
    }
  }

  void NotifyStartFailed() {
    ui_task_runner_->PostTask(FROM_HERE,
                              base::BindOnce(&CairnAgentHost::Stop, host_));
  }

  void AdoptClient(base::ScopedFD fd) {
    client_fd_ = std::move(fd);
    ++current_connection_id_;
    rx_buffer_.clear();
    tx_queue_.clear();
    tx_queued_bytes_ = 0;

    client_read_watcher_ =
        std::make_unique<base::MessagePumpForIO::FdWatchController>(FROM_HERE);
    client_write_watcher_ =
        std::make_unique<base::MessagePumpForIO::FdWatchController>(FROM_HERE);

    if (!base::CurrentIOThread::Get()->WatchFileDescriptor(
            client_fd_.get(), /*persistent=*/true,
            base::MessagePumpForIO::WATCH_READ, client_read_watcher_.get(),
            this)) {
      LOG(ERROR) << "Failed to watch accepted Cairn CDP client";
      CloseClient(/*notify_ui=*/false);
      return;
    }

    ui_task_runner_->PostTask(
        FROM_HERE, base::BindOnce(&CairnAgentHost::OnClientConnected, host_,
                                  current_connection_id_));
  }

  void ReadFromClient() {
    char chunk[kReadChunkBytes];
    while (client_fd_.is_valid()) {
      ssize_t n = HANDLE_EINTR(read(client_fd_.get(), chunk, sizeof(chunk)));
      if (n > 0) {
        size_t old_size = rx_buffer_.size();
        if (old_size + static_cast<size_t>(n) > kMaxFrameBytes) {
          LOG(ERROR) << "Cairn CDP inbound frame exceeded 100 MiB limit";
          CloseClient(/*notify_ui=*/true);
          return;
        }
        rx_buffer_.append(chunk, static_cast<size_t>(n));
        if (!DispatchCompletedFrames(old_size)) {
          return;
        }
        continue;
      }
      if (n == 0) {
        CloseClient(/*notify_ui=*/true);
        return;
      }
      if (errno == EAGAIN || errno == EWOULDBLOCK) {
        return;
      }
      PLOG(WARNING) << "Read failed on Cairn CDP client socket";
      CloseClient(/*notify_ui=*/true);
      return;
    }
  }

  bool DispatchCompletedFrames(size_t search_start) {
    size_t frame_start = 0;
    size_t scan_from = search_start;
    while (true) {
      size_t nul_pos = rx_buffer_.find('\0', scan_from);
      if (nul_pos == std::string::npos) {
        break;
      }
      std::string frame = rx_buffer_.substr(frame_start, nul_pos - frame_start);
      // Ignore empty NUL-delimited frames to stay consistent with LinuxBridge.
      if (!frame.empty()) {
        ui_task_runner_->PostTask(
            FROM_HERE,
            base::BindOnce(&CairnAgentHost::OnInboundFrame, host_,
                           current_connection_id_, std::move(frame)));
      }
      frame_start = nul_pos + 1;
      scan_from = frame_start;
    }
    if (frame_start > 0) {
      rx_buffer_.erase(0, frame_start);
    }
    return true;
  }

  void FlushWrites() {
    while (!tx_queue_.empty() && client_fd_.is_valid()) {
      PendingWrite& front = tx_queue_.front();
      std::string_view remaining_view =
          std::string_view(front.data).substr(front.offset);
      ssize_t written = posix_socket::WriteNoSigpipe(
          client_fd_.get(), remaining_view.data(), remaining_view.size());
      if (written > 0) {
        tx_queued_bytes_ -= static_cast<size_t>(written);
        front.offset += static_cast<size_t>(written);
        if (front.offset == front.data.size()) {
          tx_queue_.pop_front();
        }
        continue;
      }
      if (written < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
        if (client_write_watcher_ && !write_watch_armed_) {
          if (!base::CurrentIOThread::Get()->WatchFileDescriptor(
                  client_fd_.get(), /*persistent=*/false,
                  base::MessagePumpForIO::WATCH_WRITE,
                  client_write_watcher_.get(), this)) {
            LOG(ERROR) << "Failed to watch Cairn CDP client for write readiness";
            CloseClient(/*notify_ui=*/true);
          } else {
            write_watch_armed_ = true;
          }
        }
        return;
      }
      PLOG(WARNING) << "Write failed on Cairn CDP client socket";
      CloseClient(/*notify_ui=*/true);
      return;
    }
  }

  void CloseClient(bool notify_ui) {
    // Stop IO watchers before closing client_fd_.
    if (client_read_watcher_) {
      client_read_watcher_.reset();
    }
    if (client_write_watcher_) {
      client_write_watcher_.reset();
    }
    write_watch_armed_ = false;
    bool had_client = client_fd_.is_valid();
    uint64_t closed_id = current_connection_id_;
    client_fd_.reset();
    rx_buffer_.clear();
    tx_queue_.clear();
    tx_queued_bytes_ = 0;
    if (had_client && notify_ui) {
      ui_task_runner_->PostTask(
          FROM_HERE,
          base::BindOnce(&CairnAgentHost::OnClientDisconnected, host_,
                         closed_id));
    }
  }

  const base::FilePath socket_path_;
  const scoped_refptr<base::SingleThreadTaskRunner> ui_task_runner_;
  base::WeakPtr<CairnAgentHost> host_;

  base::ScopedFD lock_fd_;
  base::ScopedFD listen_fd_;
  base::ScopedFD client_fd_;
  bool owns_socket_ = false;
  bool write_watch_armed_ = false;
  uint64_t current_connection_id_ = 0;

  base::MessagePumpForIO::FdWatchController listen_watcher_{FROM_HERE};
  std::unique_ptr<base::MessagePumpForIO::FdWatchController>
      client_read_watcher_;
  std::unique_ptr<base::MessagePumpForIO::FdWatchController>
      client_write_watcher_;

  std::string rx_buffer_;
  std::deque<PendingWrite> tx_queue_;
  size_t tx_queued_bytes_ = 0;
};

CairnAgentHost::CairnAgentHost() = default;

CairnAgentHost::~CairnAgentHost() {
  Stop();
}

bool CairnAgentHost::Start() {
  DCHECK_CALLED_ON_VALID_SEQUENCE(ui_sequence_checker_);
  if (started_) {
    return true;
  }

  std::optional<base::FilePath> socket_path = ResolveSocketPath();
  if (!socket_path.has_value()) {
    LOG(WARNING) << "Cairn CDP socket path unavailable or too long";
    return false;
  }
  const std::string& raw_path = socket_path->value();
  if (raw_path.empty() || raw_path.size() >= sizeof(sockaddr_un::sun_path)) {
    LOG(ERROR) << "Cairn CDP socket path invalid or exceeds sun_path limit: "
               << raw_path;
    return false;
  }

  io_thread_ = std::make_unique<base::Thread>("CairnCdpSocketIO");
  base::Thread::Options options;
  options.message_pump_type = base::MessagePumpType::IO;
  if (!io_thread_->StartWithOptions(std::move(options))) {
    LOG(ERROR) << "Failed to start CairnCdpSocketIO thread";
    io_thread_.reset();
    return false;
  }

  if (!observer_registered_) {
    content::DevToolsAgentHost::AddObserver(this);
    observer_registered_ = true;
    SeedExistingTargets();
  }

  socket_worker_ = std::make_unique<SocketWorker>(
      std::move(*socket_path), content::GetUIThreadTaskRunner({}),
      weak_factory_.GetWeakPtr());
  started_ = true;

  if (teardown_pending_ && teardown_runner_ &&
      base::ThreadPoolInstance::Get() != nullptr) {
    // Wait for any prior Stop() thread teardown to finish releasing lock_fd_.
    teardown_runner_->PostTaskAndReply(
        FROM_HERE, base::DoNothing(),
        base::BindOnce(&CairnAgentHost::BeginSocketWorkerOnIoThread,
                       weak_factory_.GetWeakPtr()));
  } else {
    BeginSocketWorkerOnIoThread();
  }

  return true;
}

void CairnAgentHost::BeginSocketWorkerOnIoThread() {
  DCHECK_CALLED_ON_VALID_SEQUENCE(ui_sequence_checker_);
  teardown_pending_ = false;
  if (!started_ || !io_thread_ || !socket_worker_) {
    return;
  }
  io_thread_->task_runner()->PostTask(
      FROM_HERE,
      base::BindOnce(&SocketWorker::StartOnIoThread,
                     base::Unretained(socket_worker_.get())));
}

void CairnAgentHost::Stop() {
  DCHECK_CALLED_ON_VALID_SEQUENCE(ui_sequence_checker_);
  if (!started_ && !observer_registered_) {
    return;
  }

  weak_factory_.InvalidateWeakPtrs();
  active_connection_id_ = 0;
  DetachBrowserTarget();

  if (observer_registered_) {
    content::DevToolsAgentHost::RemoveObserver(this);
    observer_registered_ = false;
  }

  if (io_thread_) {
    auto thread = std::move(io_thread_);
    auto worker = std::move(socket_worker_);
    if (worker && thread->task_runner()) {
      thread->task_runner()->DeleteSoon(FROM_HERE, std::move(worker));
    }
    if (base::ThreadPoolInstance::Get() != nullptr) {
      if (!teardown_runner_) {
        // BLOCK_SHUTDOWN ensures Thread::Stop() joins io_thread_ after
        // ~SocketWorker() unlinks the socket rather than being dropped.
        teardown_runner_ = base::ThreadPool::CreateSequencedTaskRunner(
            {base::MayBlock(), base::TaskShutdownBehavior::BLOCK_SHUTDOWN,
             base::WithBaseSyncPrimitives(),
             base::TaskPriority::USER_VISIBLE});
      }
      teardown_pending_ = true;
      teardown_runner_->DeleteSoon(FROM_HERE, std::move(thread));
    } else {
      // Late shutdown fallback after ThreadPoolInstance::Shutdown(): signal
      // the IO thread to quit after DeleteSoon(worker) runs.
      thread->StopSoon();
      thread.release();
    }
  } else {
    socket_worker_.reset();
  }

  firewall_.Reset();
  started_ = false;
}

void CairnAgentHost::DispatchProtocolMessage(
    content::DevToolsAgentHost* agent_host,
    base::span<const uint8_t> message) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(ui_sequence_checker_);
  if (agent_host != browser_agent_host_.get()) {
    return;
  }
  std::string_view payload(reinterpret_cast<const char*>(message.data()),
                           message.size());
  firewall_.ObserveOutbound(payload);

  if (active_connection_id_ == 0 || !io_thread_ || !socket_worker_) {
    return;
  }
  io_thread_->task_runner()->PostTask(
      FROM_HERE,
      base::BindOnce(&SocketWorker::SendFrame,
                     base::Unretained(socket_worker_.get()),
                     active_connection_id_, std::string(payload)));
}

void CairnAgentHost::AgentHostClosed(content::DevToolsAgentHost* agent_host) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(ui_sequence_checker_);
  if (agent_host == browser_agent_host_.get()) {
    is_attached_ = false;
    browser_agent_host_.reset();
  }
}

bool CairnAgentHost::MayAttachToURL(const GURL& url, bool is_webui) {
  if (is_webui || url.SchemeIs("chrome") ||
      url.SchemeIs("chrome-untrusted") || url.SchemeIs("devtools") ||
      CairnAuthFirewall::IsPrivilegedUrl(url.spec())) {
    return false;
  }
  return true;
}

bool CairnAgentHost::MayAttachToRenderFrameHost(
    content::RenderFrameHost* render_frame_host) {
  return true;
}

bool CairnAgentHost::IsTrusted() {
  return true;
}

bool CairnAgentHost::MayReadLocalFiles() {
  return false;
}

bool CairnAgentHost::MayWriteLocalFiles() {
  return false;
}

bool CairnAgentHost::AllowUnsafeOperations() {
  return false;
}

bool CairnAgentHost::UsesBinaryProtocol() {
  return false;
}

std::string CairnAgentHost::GetTypeForMetrics() {
  return "Other";
}

void CairnAgentHost::DevToolsAgentHostCreated(
    content::DevToolsAgentHost* agent_host) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(ui_sequence_checker_);
  if (content::WebContents* wc = agent_host->GetWebContents()) {
    if (in_agent_create_target_) {
      CairnAgentTabMarker::Mark(wc);
    } else if (content::RenderFrameHost* opener = wc->GetOpener()) {
      CairnAgentTabMarker::PropagateIfOpenerMarked(
          wc, content::WebContents::FromRenderFrameHost(opener));
    }
  }
  firewall_.UpdateTargetUrl(agent_host->GetId(), agent_host->GetURL().spec());
}

void CairnAgentHost::DevToolsAgentHostNavigated(
    content::DevToolsAgentHost* agent_host) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(ui_sequence_checker_);
  firewall_.UpdateTargetUrl(agent_host->GetId(), agent_host->GetURL().spec());
}

void CairnAgentHost::DevToolsAgentHostDestroyed(
    content::DevToolsAgentHost* agent_host) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(ui_sequence_checker_);
  firewall_.RemoveTarget(agent_host->GetId());
}

void CairnAgentHost::OnClientConnected(uint64_t connection_id) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(ui_sequence_checker_);
  active_connection_id_ = connection_id;
  firewall_.ResetSessions();
  SeedExistingTargets();
  DetachBrowserTarget();
  AttachBrowserTarget();
}

void CairnAgentHost::OnClientDisconnected(uint64_t connection_id) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(ui_sequence_checker_);
  if (connection_id != active_connection_id_) {
    return;
  }
  active_connection_id_ = 0;
  firewall_.ResetSessions();
  DetachBrowserTarget();
}

void CairnAgentHost::OnInboundFrame(uint64_t connection_id, std::string frame) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(ui_sequence_checker_);
  if (connection_id != active_connection_id_) {
    return;
  }

  CairnAuthFirewall::Decision decision = firewall_.EvaluateInbound(frame);
  if (decision.action == CairnAuthFirewall::Decision::Action::kMalformed) {
    LOG(WARNING) << "Dropping Cairn CDP client after malformed JSON frame";
    if (io_thread_ && socket_worker_) {
      io_thread_->task_runner()->PostTask(
          FROM_HERE,
          base::BindOnce(&SocketWorker::DisconnectClient,
                         base::Unretained(socket_worker_.get()),
                         connection_id));
    }
    OnClientDisconnected(connection_id);
    return;
  }

  if (decision.action == CairnAuthFirewall::Decision::Action::kDeny) {
    if (io_thread_ && socket_worker_) {
      io_thread_->task_runner()->PostTask(
          FROM_HERE,
          base::BindOnce(&SocketWorker::SendFrame,
                         base::Unretained(socket_worker_.get()), connection_id,
                         std::move(decision.denial_response)));
    }
    return;
  }

  if (!browser_agent_host_ || !is_attached_) {
    AttachBrowserTarget();
  }
  if (!browser_agent_host_ || !is_attached_) {
    return;
  }

  const bool is_create_target =
      frame.find("\"Target.createTarget\"") != std::string::npos;
  base::AutoReset<bool> creating_guard(&in_agent_create_target_,
                                       is_create_target);
  browser_agent_host_->DispatchProtocolMessage(this, base::as_byte_span(frame));
}

void CairnAgentHost::AttachBrowserTarget() {
  DCHECK_CALLED_ON_VALID_SEQUENCE(ui_sequence_checker_);
  if (!browser_agent_host_) {
    browser_agent_host_ = content::DevToolsAgentHost::CreateForBrowser(
        base::SingleThreadTaskRunner::GetCurrentDefault(),
        content::DevToolsAgentHost::CreateServerSocketCallback());
  }
  if (browser_agent_host_ && !is_attached_) {
    is_attached_ = browser_agent_host_->AttachClient(this);
  }
}

void CairnAgentHost::DetachBrowserTarget() {
  DCHECK_CALLED_ON_VALID_SEQUENCE(ui_sequence_checker_);
  if (browser_agent_host_ && is_attached_) {
    browser_agent_host_->DetachClient(this);
  }
  is_attached_ = false;
  browser_agent_host_.reset();
}

void CairnAgentHost::SeedExistingTargets() {
  DCHECK_CALLED_ON_VALID_SEQUENCE(ui_sequence_checker_);
  for (const auto& host : content::DevToolsAgentHost::GetAll()) {
    if (host) {
      firewall_.UpdateTargetUrl(host->GetId(), host->GetURL().spec());
    }
  }
}

}  // namespace cairn
