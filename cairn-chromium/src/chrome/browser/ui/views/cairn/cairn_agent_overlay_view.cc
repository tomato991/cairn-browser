// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/cairn/cairn_agent_overlay_view.h"

#include "cc/paint/paint_flags.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/geometry/rect_f.h"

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

}  // namespace cairn
