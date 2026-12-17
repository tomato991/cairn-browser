// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_CAIRN_CAIRN_AGENT_HOST_H_
#define CHROME_BROWSER_CAIRN_CAIRN_AGENT_HOST_H_

#include <cstdint>
#include <memory>
#include <string>

#include "base/containers/span.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "base/sequence_checker.h"
#include "chrome/browser/cairn/cairn_auth_firewall.h"
#include "content/public/browser/devtools_agent_host.h"
#include "content/public/browser/devtools_agent_host_client.h"
#include "content/public/browser/devtools_agent_host_observer.h"

namespace base {
class SequencedTaskRunner;
class Thread;
}

namespace cairn {

// Bridges an in-process privileged DevToolsAgentHostClient to an AF_UNIX
// '\0'-delimited JSON-RPC socket while enforcing CairnAuthFirewall.
class CairnAgentHost : public content::DevToolsAgentHostClient,
                       public content::DevToolsAgentHostObserver {
 public:
  CairnAgentHost();
  ~CairnAgentHost() override;

  CairnAgentHost(const CairnAgentHost&) = delete;
  CairnAgentHost& operator=(const CairnAgentHost&) = delete;

  bool Start();
  void Stop();

  // content::DevToolsAgentHostClient:
  void DispatchProtocolMessage(content::DevToolsAgentHost* agent_host,
                               base::span<const uint8_t> message) override;
  void AgentHostClosed(content::DevToolsAgentHost* agent_host) override;
  bool MayAttachToURL(const GURL& url, bool is_webui) override;
  bool MayAttachToRenderFrameHost(
      content::RenderFrameHost* render_frame_host) override;
  bool IsTrusted() override;
  bool MayReadLocalFiles() override;
  bool MayWriteLocalFiles() override;
  bool AllowUnsafeOperations() override;
  bool UsesBinaryProtocol() override;
  std::string GetTypeForMetrics() override;

  // content::DevToolsAgentHostObserver:
  void DevToolsAgentHostCreated(content::DevToolsAgentHost* agent_host) override;
  void DevToolsAgentHostNavigated(
      content::DevToolsAgentHost* agent_host) override;
  void DevToolsAgentHostDestroyed(
      content::DevToolsAgentHost* agent_host) override;

 private:
  class SocketWorker;

  void OnClientConnected(uint64_t connection_id);
  void OnClientDisconnected(uint64_t connection_id);
  void OnInboundFrame(uint64_t connection_id, std::string frame);

  void AttachBrowserTarget();
  void DetachBrowserTarget();
  void SeedExistingTargets();
  void BeginSocketWorkerOnIoThread();

  SEQUENCE_CHECKER(ui_sequence_checker_);

  bool started_ = false;
  bool observer_registered_ = false;
  bool is_attached_ = false;
  bool teardown_pending_ = false;
  bool in_agent_create_target_ = false;
  uint64_t active_connection_id_ = 0;

  CairnAuthFirewall firewall_;
  scoped_refptr<content::DevToolsAgentHost> browser_agent_host_;
  scoped_refptr<base::SequencedTaskRunner> teardown_runner_;
  std::unique_ptr<base::Thread> io_thread_;
  std::unique_ptr<SocketWorker> socket_worker_;

  base::WeakPtrFactory<CairnAgentHost> weak_factory_{this};
};

}  // namespace cairn

#endif  // CHROME_BROWSER_CAIRN_CAIRN_AGENT_HOST_H_
