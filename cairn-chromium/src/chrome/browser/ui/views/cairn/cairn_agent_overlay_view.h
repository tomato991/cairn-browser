// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_AGENT_OVERLAY_VIEW_H_
#define CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_AGENT_OVERLAY_VIEW_H_

#include "chrome/browser/cairn/cairn_agent_overlay_state.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/views/view.h"

namespace cairn {

// Root BrowserView ambient glow overlay (click-through, zero DOM footprint).
// Default crisp rim: 3 DIP inner stroke alpha 0.55 + 16 DIP falloff alpha 0.16->0.
// Soft preset expands outer falloff to 32 DIP alpha 0.34->0.
class CairnAgentOverlayView : public views::View {
  METADATA_HEADER(CairnAgentOverlayView, views::View)

 public:
  CairnAgentOverlayView();
  ~CairnAgentOverlayView() override;

  void UpdateSnapshot(const OverlaySnapshot& snapshot);
  void SetSoftGlow(bool soft);

  // views::View:
  void OnPaint(gfx::Canvas* canvas) override;

 private:
  OverlaySnapshot snapshot_;
  bool soft_glow_ = false;
};

}  // namespace cairn

#endif  // CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_AGENT_OVERLAY_VIEW_H_
