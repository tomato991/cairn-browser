// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_AGENT_OVERLAY_VIEW_H_
#define CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_AGENT_OVERLAY_VIEW_H_

#include "base/memory/raw_ptr.h"
#include "base/scoped_observation.h"
#include "chrome/browser/cairn/cairn_agent_overlay_controller.h"
#include "chrome/browser/cairn/cairn_agent_overlay_state.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/views/view.h"
#include "ui/views/view_targeter_delegate.h"

namespace cairn {

class CairnAgentCapsuleView;
class CairnAgentCursorView;
class CairnAgentOrbView;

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

// Container attached to BrowserView hosting glow, cursor, capsule, and orb.
// Hit-testing permanently passes through everywhere outside visible interactive
// capsule and orb controls.
class CairnAgentOverlayHostView : public views::View,
                                  public views::ViewTargeterDelegate,
                                  public CairnAgentOverlayController::Observer {
  METADATA_HEADER(CairnAgentOverlayHostView, views::View)

 public:
  explicit CairnAgentOverlayHostView(int64_t space_id = 1);
  ~CairnAgentOverlayHostView() override;

  CairnAgentOverlayHostView(const CairnAgentOverlayHostView&) = delete;
  CairnAgentOverlayHostView& operator=(const CairnAgentOverlayHostView&) =
      delete;

  // views::View:
  void Layout(PassKey) override;

  // views::ViewTargeterDelegate:
  bool DoesIntersectRect(const views::View* target,
                         const gfx::Rect& rect) const override;
  views::View* TargetForRect(views::View* root, const gfx::Rect& rect) override;

  // CairnAgentOverlayController::Observer:
  void OnOverlaySnapshotChanged(const OverlaySnapshot& snapshot) override;

 private:
  views::View* FindInteractiveChild(const views::View* root,
                                    const gfx::Rect& rect) const;
  void HandleCapsuleCommand(OverlayCommand command);
  void OnOrbPressed();

  int64_t space_id_ = 1;
  bool drawer_open_ = false;
  raw_ptr<CairnAgentOverlayView> glow_view_ = nullptr;
  raw_ptr<CairnAgentCursorView> cursor_view_ = nullptr;
  raw_ptr<CairnAgentCapsuleView> capsule_view_ = nullptr;
  raw_ptr<CairnAgentOrbView> orb_view_ = nullptr;
  base::ScopedObservation<CairnAgentOverlayController,
                          CairnAgentOverlayController::Observer>
      overlay_observation_{this};
};

}  // namespace cairn

#endif  // CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_AGENT_OVERLAY_VIEW_H_
