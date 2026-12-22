// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_AGENT_ORB_VIEW_H_
#define CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_AGENT_ORB_VIEW_H_

#include "base/functional/callback.h"
#include "chrome/browser/cairn/cairn_agent_overlay_state.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/views/controls/button/button.h"

namespace cairn {

// Right-edge 34 DIP floating status orb (right margin 16 DIP). Emits subtle
// glow only while agent is active; toggles the redacted micro-timeline drawer.
class CairnAgentOrbView : public views::Button {
  METADATA_HEADER(CairnAgentOrbView, views::Button)

 public:
  explicit CairnAgentOrbView(PressedCallback callback);
  ~CairnAgentOrbView() override;

  void UpdateSnapshot(const OverlaySnapshot& snapshot);
  bool drawer_open() const { return drawer_open_; }
  void SetDrawerOpen(bool open);

  // views::View:
  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override;
  void PaintButtonContents(gfx::Canvas* canvas) override;

 private:
  OverlaySnapshot snapshot_;
  bool drawer_open_ = false;
};

}  // namespace cairn

#endif  // CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_AGENT_ORB_VIEW_H_
