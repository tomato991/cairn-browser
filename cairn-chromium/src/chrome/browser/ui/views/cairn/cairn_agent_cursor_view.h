// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_AGENT_CURSOR_VIEW_H_
#define CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_AGENT_CURSOR_VIEW_H_

#include "chrome/browser/cairn/cairn_agent_overlay_state.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/views/view.h"

namespace cairn {

// Display-only virtual agent cursor (22 DIP pointer, 120ms ease-out target,
// <=150ms click ripple, 28 DIP action pill). Never moves the real OS pointer.
class CairnAgentCursorView : public views::View {
  METADATA_HEADER(CairnAgentCursorView, views::View)

 public:
  CairnAgentCursorView();
  ~CairnAgentCursorView() override;

  void UpdateSnapshot(const OverlaySnapshot& snapshot);

  // views::View:
  void OnPaint(gfx::Canvas* canvas) override;

 private:
  OverlaySnapshot snapshot_;
};

}  // namespace cairn

#endif  // CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_AGENT_CURSOR_VIEW_H_
