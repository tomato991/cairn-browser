// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/cairn/cairn_agent_tab_marker.h"

#include "content/public/browser/browser_context.h"
#include "content/public/browser/browser_thread.h"
#include "content/public/browser/web_contents.h"

namespace cairn {

CairnAgentTabMarker::CairnAgentTabMarker(content::WebContents* contents)
    : content::WebContentsUserData<CairnAgentTabMarker>(*contents),
      content::WebContentsObserver(contents) {}

CairnAgentTabMarker::~CairnAgentTabMarker() = default;

void CairnAgentTabMarker::Mark(content::WebContents* contents) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (contents) {
    CreateForWebContents(contents);
  }
}

bool CairnAgentTabMarker::IsAgentOrOffTheRecord(
    content::WebContents* contents) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  return !contents || !contents->GetBrowserContext() ||
         contents->GetBrowserContext()->IsOffTheRecord() ||
         FromWebContents(contents) != nullptr;
}

void CairnAgentTabMarker::PropagateIfOpenerMarked(
    content::WebContents* contents,
    content::WebContents* opener) {
  DCHECK_CURRENTLY_ON(content::BrowserThread::UI);
  if (opener && IsAgentOrOffTheRecord(opener)) {
    Mark(contents);
  }
}

void CairnAgentTabMarker::DidOpenRequestedURL(
    content::WebContents* new_contents,
    content::RenderFrameHost* source_render_frame_host,
    const GURL& url,
    const content::Referrer& referrer,
    WindowOpenDisposition disposition,
    ui::PageTransition transition,
    bool started_from_context_menu,
    bool renderer_initiated) {
  Mark(new_contents);
}

WEB_CONTENTS_USER_DATA_KEY_IMPL(CairnAgentTabMarker);

}  // namespace cairn
