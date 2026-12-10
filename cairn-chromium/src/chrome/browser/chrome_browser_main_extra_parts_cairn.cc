// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/chrome_browser_main_extra_parts_cairn.h"

#include <memory>

#include "chrome/browser/cairn/cairn_agent_host.h"

ChromeBrowserMainExtraPartsCairn::ChromeBrowserMainExtraPartsCairn() = default;

ChromeBrowserMainExtraPartsCairn::~ChromeBrowserMainExtraPartsCairn() = default;

void ChromeBrowserMainExtraPartsCairn::PostProfileInit(Profile* profile,
                                                       bool is_initial_profile) {
  if (!is_initial_profile || agent_host_) {
    return;
  }
  agent_host_ = std::make_unique<cairn::CairnAgentHost>();
  agent_host_->Start();
}

void ChromeBrowserMainExtraPartsCairn::PostMainMessageLoopRun() {
  if (agent_host_) {
    agent_host_->Stop();
    agent_host_.reset();
  }
}
