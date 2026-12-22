// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/cairn/cairn_agent_overlay_view.h"

#include <algorithm>
#include <memory>

#include "base/functional/bind.h"
#include "cc/paint/paint_flags.h"
#include "chrome/browser/ui/views/cairn/cairn_agent_capsule_view.h"
#include "chrome/browser/ui/views/cairn/cairn_agent_cursor_view.h"
#include "chrome/browser/ui/views/cairn/cairn_agent_orb_view.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/compositor/layer.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/views/view_targeter.h"

namespace cairn {
namespace {

constexpr float kInnerRimDip = 3.0f;
constexpr float kCrispSpreadDip = 16.0f;
constexpr float kSoftSpreadDip = 32.0f;

}  // namespace

CairnAgentOverlayView::CairnAgentOverlayView() {
  // Permanent click-through: ambient glow must never capture user input.
  SetCanProcessEventsWithinSubtree(false);
  SetPaintToLayer();
  layer()->SetFillsBoundsOpaquely(false);
  SetVisible(false);
}

CairnAgentOverlayView::~CairnAgentOverlayView() = default;

void CairnAgentOverlayView::UpdateSnapshot(const OverlaySnapshot& snapshot) {
  snapshot_ = snapshot;
  const bool active = snapshot_.state != OverlayState::kIdle &&
                      snapshot_.state != OverlayState::kStopped;
  SetVisible(active);
  if (active) {
    SchedulePaint();
  }
}

void CairnAgentOverlayView::SetSoftGlow(bool soft) {
  soft_glow_ = soft;
  if (GetVisible()) {
    SchedulePaint();
  }
}

void CairnAgentOverlayView::OnPaint(gfx::Canvas* canvas) {
  const gfx::RectF bounds(GetLocalBounds());
  if (bounds.IsEmpty()) {
    return;
  }
  const bool warn = snapshot_.state == OverlayState::kWaitingUser ||
                    snapshot_.state == OverlayState::kPaused ||
                    snapshot_.risk != OverlayRisk::kNone;
  const bool stopping = snapshot_.state == OverlayState::kStopping;
  const SkColor base = warn       ? SkColorSetRGB(0xF5, 0xB0, 0x41)
                       : stopping ? SkColorSetRGB(0xFB, 0x71, 0x85)
                                  : SkColorSetRGB(0x37, 0xB8, 0xFF);
  const float spread = soft_glow_ ? kSoftSpreadDip : kCrispSpreadDip;
  const float max_alpha = soft_glow_ ? 0.34f : 0.16f;

  // Outer soft vignette layers (premultiplied linear attenuation).
  constexpr int kSteps = 6;
  for (int i = 0; i < kSteps; ++i) {
    const float t = static_cast<float>(i + 1) / kSteps;
    const float inset = t * spread;
    const float alpha = max_alpha * (1.0f - t);
    cc::PaintFlags flags;
    flags.setStyle(cc::PaintFlags::kStroke_Style);
    flags.setAntiAlias(true);
    flags.setStrokeWidth(spread / kSteps + 1.0f);
    flags.setColor(SkColorSetA(base, static_cast<U8CPU>(alpha * 255.0f)));
    gfx::RectF ring = bounds;
    ring.Inset(inset);
    canvas->DrawRoundRect(ring, 12.0f, flags);
  }

  // Crisp 3 DIP inner rim.
  cc::PaintFlags rim;
  rim.setStyle(cc::PaintFlags::kStroke_Style);
  rim.setAntiAlias(true);
  rim.setStrokeWidth(kInnerRimDip);
  rim.setColor(SkColorSetA(base, static_cast<U8CPU>(0.55f * 255.0f)));
  gfx::RectF rim_rect = bounds;
  rim_rect.Inset(kInnerRimDip * 0.5f);
  canvas->DrawRoundRect(rim_rect, 12.0f, rim);
}

BEGIN_METADATA(CairnAgentOverlayView)
END_METADATA

CairnAgentOverlayHostView::CairnAgentOverlayHostView(int64_t space_id)
    : space_id_(space_id) {
  SetEventTargeter(std::make_unique<views::ViewTargeter>(this));
  glow_view_ = AddChildView(std::make_unique<CairnAgentOverlayView>());
  cursor_view_ = AddChildView(std::make_unique<CairnAgentCursorView>());
  capsule_view_ = AddChildView(std::make_unique<CairnAgentCapsuleView>(
      base::BindRepeating(&CairnAgentOverlayHostView::HandleCapsuleCommand,
                          base::Unretained(this))));
  orb_view_ = AddChildView(std::make_unique<CairnAgentOrbView>(
      base::BindRepeating(&CairnAgentOverlayHostView::OnOrbPressed,
                          base::Unretained(this))));
  CairnAgentOverlayController* controller = GetSharedOverlayController();
  controller->AddObserver(this);
  OnOverlaySnapshotChanged(controller->GetSnapshot(space_id_));
}

CairnAgentOverlayHostView::~CairnAgentOverlayHostView() {
  GetSharedOverlayController()->RemoveObserver(this);
}

void CairnAgentOverlayHostView::Layout(PassKey) {
  const gfx::Rect bounds = GetLocalBounds();
  if (glow_view_) {
    glow_view_->SetBoundsRect(bounds);
  }
  if (cursor_view_) {
    cursor_view_->SetBoundsRect(bounds);
  }
  if (capsule_view_) {
    const gfx::Size pref = capsule_view_->GetPreferredSize(
        views::SizeBounds(bounds.width(), bounds.height()));
    const int x = std::max(12, (bounds.width() - pref.width()) / 2);
    const int y = std::max(0, bounds.height() - pref.height() - 20);
    capsule_view_->SetBounds(x, y, pref.width(), pref.height());
  }
  if (orb_view_) {
    constexpr int kOrbSize = 34;
    const int x = std::max(0, bounds.width() - kOrbSize - 16);
    const int y = std::max(0, (bounds.height() - kOrbSize) / 2);
    orb_view_->SetBounds(x, y, kOrbSize, kOrbSize);
  }
}

bool CairnAgentOverlayHostView::DoesIntersectRect(
    const views::View* target,
    const gfx::Rect& rect) const {
  if (target != this) {
    return views::ViewTargeterDelegate::DoesIntersectRect(target, rect);
  }
  for (const views::View* interactive :
       {static_cast<const views::View*>(capsule_view_),
        static_cast<const views::View*>(orb_view_)}) {
    if (!interactive || !interactive->GetVisible()) {
      continue;
    }
    const gfx::Rect local =
        views::View::ConvertRectToTarget(this, interactive, rect);
    if (interactive->HitTestRect(local)) {
      return true;
    }
  }
  return false;
}

views::View* CairnAgentOverlayHostView::TargetForRect(views::View* root,
                                                      const gfx::Rect& rect) {
  for (views::View* interactive : {static_cast<views::View*>(capsule_view_),
                                  static_cast<views::View*>(orb_view_)}) {
    if (!interactive || !interactive->GetVisible()) {
      continue;
    }
    const gfx::Rect local =
        views::View::ConvertRectToTarget(root, interactive, rect);
    if (interactive->HitTestRect(local)) {
      if (views::View* handler = interactive->GetEventHandlerForRect(local)) {
        return handler;
      }
    }
  }
  // Never return nullptr if called directly due to rounding; RootView::UpdateCursor
  // dereferences the returned target unconditionally.
  return root;
}

void CairnAgentOverlayHostView::OnOverlaySnapshotChanged(
    const OverlaySnapshot& snapshot) {
  if (snapshot.space_id != space_id_) {
    return;
  }
  const bool active = snapshot.state != OverlayState::kIdle &&
                      snapshot.state != OverlayState::kStopped;
  SetCanProcessEventsWithinSubtree(active);
  if (glow_view_) {
    glow_view_->UpdateSnapshot(snapshot);
  }
  if (cursor_view_) {
    cursor_view_->UpdateSnapshot(snapshot);
  }
  if (capsule_view_) {
    capsule_view_->UpdateSnapshot(snapshot);
  }
  if (orb_view_) {
    orb_view_->UpdateSnapshot(snapshot);
  }
}

void CairnAgentOverlayHostView::HandleCapsuleCommand(OverlayCommand command) {
  CairnAgentOverlayController* controller = GetSharedOverlayController();
  const OverlaySnapshot snap = controller->GetSnapshot(space_id_);
  OverlayControlRequest req;
  req.space_id = space_id_;
  req.lease_epoch = snap.epoch;
  req.command = command;
  controller->ControlTask(req);
}

void CairnAgentOverlayHostView::OnOrbPressed() {
  drawer_open_ = !drawer_open_;
  if (orb_view_) {
    orb_view_->SetDrawerOpen(drawer_open_);
  }
}

BEGIN_METADATA(CairnAgentOverlayHostView)
END_METADATA

}  // namespace cairn
