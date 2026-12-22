// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/cairn/cairn_agent_orb_view.h"

#include "cc/paint/paint_flags.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/gfx/canvas.h"

namespace cairn {
namespace {

constexpr int kOrbSizeDip = 34;

}  // namespace

CairnAgentOrbView::CairnAgentOrbView(PressedCallback callback)
    : views::Button(std::move(callback)) {
  SetVisible(false);
}

CairnAgentOrbView::~CairnAgentOrbView() = default;

void CairnAgentOrbView::UpdateSnapshot(const OverlaySnapshot& snapshot) {
  snapshot_ = snapshot;
  const bool active = snapshot_.state != OverlayState::kIdle &&
                      snapshot_.state != OverlayState::kStopped;
  SetVisible(active);
  if (active) {
    SchedulePaint();
  }
}

void CairnAgentOrbView::SetDrawerOpen(bool open) {
  drawer_open_ = open;
  SchedulePaint();
}

gfx::Size CairnAgentOrbView::CalculatePreferredSize(
    const views::SizeBounds& available_size) const {
  return gfx::Size(kOrbSizeDip, kOrbSizeDip);
}

void CairnAgentOrbView::PaintButtonContents(gfx::Canvas* canvas) {
  const gfx::RectF bounds(GetLocalBounds());
  const gfx::PointF center = bounds.CenterPoint();
  const bool active = snapshot_.state == OverlayState::kPlanning ||
                      snapshot_.state == OverlayState::kActing;
  const SkColor color = snapshot_.risk != OverlayRisk::kNone ||
                                snapshot_.state == OverlayState::kWaitingUser
                            ? SkColorSetRGB(0xF5, 0xB0, 0x41)
                            : SkColorSetRGB(0x37, 0xB8, 0xFF);
  if (active) {
    cc::PaintFlags halo;
    halo.setAntiAlias(true);
    halo.setColor(SkColorSetA(color, 0x44));
    canvas->DrawCircle(center, 16.0f, halo);
  }
  cc::PaintFlags core;
  core.setAntiAlias(true);
  core.setColor(SkColorSetARGB(0xEB, 0x11, 0x1B, 0x2A));
  canvas->DrawCircle(center, 13.0f, core);

  cc::PaintFlags ring;
  ring.setAntiAlias(true);
  ring.setStyle(cc::PaintFlags::kStroke_Style);
  ring.setStrokeWidth(2.0f);
  ring.setColor(color);
  canvas->DrawCircle(center, 12.0f, ring);
}

BEGIN_METADATA(CairnAgentOrbView)
END_METADATA

}  // namespace cairn
