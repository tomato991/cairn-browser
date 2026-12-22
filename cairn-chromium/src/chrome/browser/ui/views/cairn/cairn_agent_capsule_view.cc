// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/cairn/cairn_agent_capsule_view.h"

#include <algorithm>

#include "cc/paint/paint_flags.h"
#include "third_party/skia/include/core/SkColor.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/events/event.h"
#include "ui/events/keycodes/keyboard_codes.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/geometry/rect_f.h"

namespace cairn {
namespace {

constexpr int kCapsuleHeightDip = 54;
constexpr int kCapsuleMaxWidthDip = 560;
constexpr float kCapsuleRadiusDip = 27.0f;

}  // namespace

CairnAgentCapsuleView::CairnAgentCapsuleView(ControlCallback on_command)
    : on_command_(std::move(on_command)) {
  SetFocusBehavior(FocusBehavior::ACCESSIBLE_ONLY);
  SetVisible(false);
}

CairnAgentCapsuleView::~CairnAgentCapsuleView() = default;

void CairnAgentCapsuleView::UpdateSnapshot(const OverlaySnapshot& snapshot) {
  snapshot_ = snapshot;
  const bool active = snapshot_.state != OverlayState::kIdle &&
                      snapshot_.state != OverlayState::kStopped;
  SetVisible(active);
  if (active) {
    SchedulePaint();
  }
}

gfx::Size CairnAgentCapsuleView::CalculatePreferredSize(
    const views::SizeBounds& available_size) const {
  int max_w = kCapsuleMaxWidthDip;
  if (available_size.width().is_bounded()) {
    max_w = std::min(max_w, std::max(260, available_size.width().value() - 24));
  }
  return gfx::Size(max_w, kCapsuleHeightDip);
}

bool CairnAgentCapsuleView::OnKeyPressed(const ui::KeyEvent& event) {
  // Scoped strictly to focused trusted Chrome control view; never steals site Esc.
  if (event.key_code() == ui::VKEY_ESCAPE && on_command_ &&
      (snapshot_.state == OverlayState::kPlanning ||
       snapshot_.state == OverlayState::kActing)) {
    on_command_.Run(OverlayCommand::kPause);
    return true;
  }
  return views::View::OnKeyPressed(event);
}

void CairnAgentCapsuleView::OnPaint(gfx::Canvas* canvas) {
  const gfx::RectF bounds(GetLocalBounds());
  cc::PaintFlags bg;
  bg.setAntiAlias(true);
  bg.setColor(SkColorSetARGB(0xEB, 0x11, 0x1B, 0x2A));  // #111B2A alpha ~0.92
  canvas->DrawRoundRect(bounds, kCapsuleRadiusDip, bg);

  cc::PaintFlags border;
  border.setStyle(cc::PaintFlags::kStroke_Style);
  border.setAntiAlias(true);
  border.setStrokeWidth(1.0f);
  border.setColor(SkColorSetARGB(0x1F, 0xFF, 0xFF, 0xFF));  // white alpha 0.12
  gfx::RectF inner = bounds;
  inner.Inset(0.5f);
  canvas->DrawRoundRect(inner, kCapsuleRadiusDip, border);
}

BEGIN_METADATA(CairnAgentCapsuleView)
END_METADATA

}  // namespace cairn
