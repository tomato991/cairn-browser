// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_AGENT_CAPSULE_VIEW_H_
#define CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_AGENT_CAPSULE_VIEW_H_

#include "base/functional/callback.h"
#include "chrome/browser/cairn/cairn_agent_overlay_state.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/views/view.h"

namespace cairn {

// Trusted bottom-center floating control capsule (54 DIP height, <=560 DIP
// width, 27 DIP radius, #111B2A alpha 0.92). Buttons maintain >=44x44 DIP touch
// targets and invoke Cairn.controlTask directly over Browser UI, never JS.
// Esc pauses only when this trusted control surface holds keyboard focus.
class CairnAgentCapsuleView : public views::View {
  METADATA_HEADER(CairnAgentCapsuleView, views::View)

 public:
  using ControlCallback = base::RepeatingCallback<void(OverlayCommand)>;

  explicit CairnAgentCapsuleView(ControlCallback on_command);
  ~CairnAgentCapsuleView() override;

  void UpdateSnapshot(const OverlaySnapshot& snapshot);

  // views::View:
  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override;
  bool OnKeyPressed(const ui::KeyEvent& event) override;
  void OnPaint(gfx::Canvas* canvas) override;

 private:
  ControlCallback on_command_;
  OverlaySnapshot snapshot_;
};

}  // namespace cairn

#endif  // CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_AGENT_CAPSULE_VIEW_H_
