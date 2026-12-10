// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_CHROME_BROWSER_MAIN_EXTRA_PARTS_CAIRN_H_
#define CHROME_BROWSER_CHROME_BROWSER_MAIN_EXTRA_PARTS_CAIRN_H_

#include <memory>

#include "chrome/browser/chrome_browser_main_extra_parts.h"

namespace cairn {
class CairnAgentHost;
}

class ChromeBrowserMainExtraPartsCairn : public ChromeBrowserMainExtraParts {
 public:
  ChromeBrowserMainExtraPartsCairn();
  ~ChromeBrowserMainExtraPartsCairn() override;

  ChromeBrowserMainExtraPartsCairn(const ChromeBrowserMainExtraPartsCairn&) =
      delete;
  ChromeBrowserMainExtraPartsCairn& operator=(
      const ChromeBrowserMainExtraPartsCairn&) = delete;

  // ChromeBrowserMainExtraParts:
  void PostProfileInit(Profile* profile, bool is_initial_profile) override;
  void PostMainMessageLoopRun() override;

 private:
  std::unique_ptr<cairn::CairnAgentHost> agent_host_;
};

#endif  // CHROME_BROWSER_CHROME_BROWSER_MAIN_EXTRA_PARTS_CAIRN_H_
