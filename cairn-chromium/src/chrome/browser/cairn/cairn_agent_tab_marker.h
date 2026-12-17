// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_CAIRN_CAIRN_AGENT_TAB_MARKER_H_
#define CHROME_BROWSER_CAIRN_CAIRN_AGENT_TAB_MARKER_H_

#include "content/public/browser/web_contents_observer.h"
#include "content/public/browser/web_contents_user_data.h"

namespace content {
class WebContents;
}

namespace cairn {

// UI-sequence-only and browser-owned. Agent creation paths must mark the
// contents before inserting it into a user's observed TabStripModel.
class CairnAgentTabMarker final
    : public content::WebContentsUserData<CairnAgentTabMarker>,
      public content::WebContentsObserver {
 public:
  ~CairnAgentTabMarker() override;

  static void Mark(content::WebContents* contents);
  static bool IsAgentOrOffTheRecord(content::WebContents* contents);
  static void PropagateIfOpenerMarked(content::WebContents* contents,
                                      content::WebContents* opener);

  // content::WebContentsObserver:
  void DidOpenRequestedURL(content::WebContents* new_contents,
                           content::RenderFrameHost* source_render_frame_host,
                           const GURL& url,
                           const content::Referrer& referrer,
                           WindowOpenDisposition disposition,
                           ui::PageTransition transition,
                           bool started_from_context_menu,
                           bool renderer_initiated) override;

 private:
  friend class content::WebContentsUserData<CairnAgentTabMarker>;
  explicit CairnAgentTabMarker(content::WebContents* contents);
  WEB_CONTENTS_USER_DATA_KEY_DECL();
};

}  // namespace cairn

#endif  // CHROME_BROWSER_CAIRN_CAIRN_AGENT_TAB_MARKER_H_
