// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/cairn/cairn_agent_cursor_view.h"

#include <algorithm>

#include "cc/paint/paint_flags.h"
#include "third_party/skia/include/core/SkColor.h"
#include "third_party/skia/include/core/SkPathBuilder.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/compositor/layer.h"
#include "ui/gfx/canvas.h"

namespace cairn {
namespace {

constexpr float kCursorSizeDip = 22.0f;
constexpr float kRippleRadiusDip = 14.0f;

}  // namespace

CairnAgentCursorView::CairnAgentCursorView() {
  // Permanent click-through: virtual cursor never intercepts input.
  SetCanProcessEventsWithinSubtree(false);
  SetPaintToLayer();
  layer()->SetFillsBoundsOpaquely(false);
  SetVisible(false);
}

CairnAgentCursorView::~CairnAgentCursorView() = default;

void CairnAgentCursorView::UpdateSnapshot(const OverlaySnapshot& snapshot) {
  snapshot_ = snapshot;
  const bool show = snapshot_.cursor.visible &&
                    snapshot_.state != OverlayState::kIdle &&
                    snapshot_.state != OverlayState::kStopped;
  SetVisible(show);
  if (show) {
    SchedulePaint();
  }
}

void CairnAgentCursorView::OnPaint(gfx::Canvas* canvas) {
  if (!snapshot_.cursor.visible) {
    return;
  }
  const gfx::Rect bounds = GetLocalBounds();
  const float x = std::clamp(static_cast<float>(snapshot_.cursor.x), 0.0f,
                             std::max(0.0f, bounds.width() - kCursorSizeDip));
  const float y = std::clamp(static_cast<float>(snapshot_.cursor.y), 0.0f,
                             std::max(0.0f, bounds.height() - kCursorSizeDip));

  if (snapshot_.cursor.ripple) {
    cc::PaintFlags ripple;
    ripple.setAntiAlias(true);
    ripple.setStyle(cc::PaintFlags::kStroke_Style);
    ripple.setStrokeWidth(2.0f);
    ripple.setColor(SkColorSetARGB(0xCC, 0x37, 0xB8, 0xFF));
    canvas->DrawCircle(gfx::PointF(x, y), kRippleRadiusDip, ripple);
  }

  SkPathBuilder builder;
  builder.moveTo(x, y);
  builder.lineTo(x + 16.0f, y + 10.0f);
  builder.lineTo(x + 9.0f, y + 11.5f);
  builder.lineTo(x + 5.5f, y + 19.0f);
  builder.close();
  const SkPath pointer = builder.detach();

  cc::PaintFlags fill;
  fill.setAntiAlias(true);
  fill.setColor(SkColorSetRGB(0x0F, 0x17, 0x2A));
  canvas->DrawPath(pointer, fill);

  cc::PaintFlags stroke;
  stroke.setAntiAlias(true);
  stroke.setStyle(cc::PaintFlags::kStroke_Style);
  stroke.setStrokeWidth(1.5f);
  stroke.setColor(SkColorSetRGB(0xE0, 0xF2, 0xFE));
  canvas->DrawPath(pointer, stroke);
}

BEGIN_METADATA(CairnAgentCursorView)
END_METADATA

}  // namespace cairn
