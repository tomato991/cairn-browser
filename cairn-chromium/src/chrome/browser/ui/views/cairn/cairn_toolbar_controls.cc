// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/cairn/cairn_toolbar_controls.h"

#include <algorithm>
#include <array>
#include <atomic>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <string>
#include <string_view>
#include <utility>

#include "base/base_paths.h"
#include "base/files/file_path.h"
#include "base/functional/bind.h"
#include "base/path_service.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/string_util.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/task_traits.h"
#include "base/task/thread_pool.h"
#include "build/build_config.h"
#include "cc/paint/paint_flags.h"
#include "cc/paint/paint_shader.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/themes/theme_service.h"
#include "chrome/browser/themes/theme_service_factory.h"
#include "chrome/browser/ui/browser_tabstrip.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/chrome_pages.h"
#include "chrome/browser/ui/color/chrome_color_id.h"
#include "chrome/browser/ui/tabs/tab_group_model.h"
#include "chrome/browser/ui/tabs/tab_group_theme.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/cairn/cairn_spaces_service.h"
#include "chrome/common/webui_url_constants.h"
#include "components/tab_groups/tab_group_color.h"
#include "components/tab_groups/tab_group_visual_data.h"
#include "components/tabs/public/tab_group.h"
#include "content/public/browser/navigation_controller.h"
#include "content/public/common/referrer.h"
#include "content/public/browser/web_contents.h"
#include "third_party/skia/include/core/SkColor.h"
#include "third_party/skia/include/core/SkPoint.h"
#include "third_party/skia/include/core/SkTileMode.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/base/mojom/menu_source_type.mojom.h"
#include "ui/base/page_transition_types.h"
#include "ui/color/color_provider.h"
#include "ui/gfx/canvas.h"
#include "ui/gfx/font_list.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/point.h"
#include "ui/gfx/geometry/point_f.h"
#include "ui/gfx/geometry/rect.h"
#include "ui/gfx/geometry/rect_conversions.h"
#include "ui/gfx/geometry/rect_f.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/range/range.h"
#include "ui/gfx/text_constants.h"
#include "ui/native_theme/native_theme.h"
#include "ui/views/accessibility/view_accessibility.h"
#include "ui/views/controls/button/button.h"
#include "ui/views/controls/menu/menu_runner.h"
#include "ui/views/controls/menu/menu_types.h"
#include "ui/views/layout/box_layout.h"
#include "url/gurl.h"

namespace {

constexpr char kHandOffFlagFilename[] = "cairn_handoff_active";
constexpr char kDefaultAssetsDir[] = "/opt/cairn/lib/out/assets";

// Command IDs for Space Pill menu.
constexpr int kCmdSpaceBase = 1000;
constexpr int kCmdArchiveRestoreBase = 1500;
constexpr int kCmdArchiveSaveStrict = 1850;
constexpr int kCmdArchiveSaveWithHomepages = 1851;
constexpr int kCmdArchiveToggleAuto = 1852;
constexpr int kCmdNewSpace = 1901;
constexpr int kCmdToggleSidebar = 1902;
constexpr int kCmdImportChrome = 1903;

// Command IDs for Theme Orb & App Menu.
constexpr int kCmdThemeBase = 2000;
constexpr int kCmdThemeSystem = 2099;
constexpr int kCmdAppCommandDeck = 3001;
constexpr int kCmdAppStudio3d = 3002;
constexpr int kCmdAppExtensions = 3003;
constexpr int kCmdAppNewSpace = 3004;
constexpr int kCmdAppToggleSidebar = 3005;
constexpr int kCmdAppImportChrome = 3006;
constexpr int kCmdAppBookmarks = 3007;
constexpr int kCmdAppHistory = 3008;
constexpr int kCmdAppDownloads = 3009;
constexpr int kCmdAppSettings = 3010;
constexpr int kCmdAppAbout = 3011;
constexpr int kCmdAppArchiveSaveStrict = 3101;
constexpr int kCmdAppArchiveSaveWithHomepages = 3102;
constexpr int kCmdAppArchiveToggleAuto = 3103;
constexpr int kCmdAppArchiveRestoreBase = 3200;

std::u16string FormatArchivePreviewLabel(std::u16string prefix,
                                         const cairn::SnapshotPreview& preview) {
  return prefix + u" (Keep " + base::NumberToString16(preview.kept_count) +
         u" · Sanitized " + base::NumberToString16(preview.sanitized_count) +
         u" · Skipped " + base::NumberToString16(preview.dropped_count) + u")";
}

std::u16string FormatSnapshotMenuLabel(const cairn::ArchivedSnapshot& snap,
                                       size_t index) {
  std::u16string tag =
      snap.kind == cairn::SnapshotKind::kAuto ? u"[Auto] " : u"[Saved] ";
  std::u16string label = !snap.name.empty()
                             ? base::UTF8ToUTF16(snap.name)
                             : (!snap.space_name.empty()
                                    ? base::UTF8ToUTF16(snap.space_name)
                                    : (u"Session #" +
                                       base::NumberToString16(index + 1)));
  return tag + label + u" (" + base::NumberToString16(snap.tabs.size()) +
         u" tabs)";
}

bool IsSystemDarkMode() {
  return ui::NativeTheme::GetInstanceForNativeUi()->preferred_color_scheme() ==
         ui::NativeTheme::PreferredColorScheme::kDark;
}

std::filesystem::path ProfileDirFromBrowser(BrowserWindowInterface* browser) {
  if (!browser || !browser->GetProfile()) {
    return {};
  }
  return std::filesystem::path(browser->GetProfile()->GetPath().value());
}

std::string ResolveActiveThemeId(BrowserWindowInterface* browser) {
  return cairn::GetActiveThemeId(ProfileDirFromBrowser(browser));
}

const cairn::CairnThemePalette& ResolveActivePalette(
    BrowserWindowInterface* browser,
    std::string* out_theme_id = nullptr) {
  const std::string id = ResolveActiveThemeId(browser);
  if (out_theme_id) {
    *out_theme_id = id;
  }
  return cairn::GetThemePalette(id, IsSystemDarkMode());
}

std::string AppendOrReplaceThemeParam(std::string url_str,
                                      std::string_view theme_id) {
  if (theme_id.empty()) {
    return url_str;
  }
  const size_t q_pos = url_str.find('?');
  if (q_pos == std::string::npos) {
    return url_str + "?theme=" + std::string(theme_id);
  }
  const size_t theme_pos = url_str.find("theme=", q_pos);
  if (theme_pos == std::string::npos) {
    return url_str + "&theme=" + std::string(theme_id);
  }
  const size_t val_start = theme_pos + 6;
  const size_t amp_pos = url_str.find('&', val_start);
  if (amp_pos == std::string::npos) {
    url_str.replace(val_start, url_str.size() - val_start, theme_id);
  } else {
    url_str.replace(val_start, amp_pos - val_start, theme_id);
  }
  return url_str;
}

std::array<std::filesystem::path, 3> ResolveBundleAssetsDir() {
  std::array<std::filesystem::path, 3> dirs;
  if (const char* env_dir = std::getenv("CAIRN_ASSETS_DIR")) {
    dirs[0] = env_dir;
  }
#if BUILDFLAG(IS_MAC)
  base::FilePath exe;
  if (base::PathService::Get(base::FILE_EXE, &exe)) {
    const auto macos = std::filesystem::path(exe.value()).parent_path();
    if (macos.filename() == "MacOS" &&
        macos.parent_path().filename() == "Contents") {
      dirs[1] = macos.parent_path() / "Resources" / "cairn-assets";
    }
  }
#endif
  dirs[2] = kDefaultAssetsDir;
  return dirs;
}

GURL ResolveCairnAssetUrl(std::string_view relative,
                          std::string_view theme_id,
                          bool bundle_only = false) {
  const auto dirs = ResolveBundleAssetsDir();
  for (const auto& dir : dirs) {
    // Startup must not silently open an environment or Linux fallback path.
    if (dir.empty() || (bundle_only && dir != dirs[1])) {
      continue;
    }
    const auto candidate = dir / relative;
    std::error_code ec;
    const bool exists = bundle_only
                            ? std::filesystem::is_regular_file(candidate, ec)
                            : std::filesystem::exists(candidate, ec);
    if (exists && !ec) {
      std::string path = candidate.string();
#if BUILDFLAG(IS_MAC)
      base::ReplaceSubstringsAfterOffset(&path, 0, "%", "%25");
      base::ReplaceSubstringsAfterOffset(&path, 0, "?", "%3F");
      base::ReplaceSubstringsAfterOffset(&path, 0, "#", "%23");
#endif
      return GURL("file://" + path + "?theme=" + std::string(theme_id));
    }
  }
  return GURL();
}

void ApplyCinemaPalette(ThemeService* theme_service,
                        const cairn::CairnThemePalette& palette) {
  theme_service->SetBrowserColorScheme(
      palette.is_dark ? ThemeService::BrowserColorScheme::kDark
                      : ThemeService::BrowserColorScheme::kLight);
  theme_service->BuildAutogeneratedThemeFromColor(
      static_cast<SkColor>(palette.bg));
}

GURL ResolveCairnHomeUrl(std::string_view effective_theme_id) {
  GURL home = ResolveCairnAssetUrl("home.html", effective_theme_id);
  if (!home.is_empty()) {
    return home;
  }
  if (const char* env_home = std::getenv("CAIRN_HOME_URL");
      env_home != nullptr && *env_home != '\0') {
    return GURL(AppendOrReplaceThemeParam(env_home, effective_theme_id));
  }
  return GURL(chrome::kChromeUINewTabURL);
}

GURL ResolveCairnStudioUrl(std::string_view effective_theme_id) {
  GURL studio =
      ResolveCairnAssetUrl("studio/3d-studio.html", effective_theme_id);
  return studio.is_empty() ? GURL(chrome::kChromeUINewTabURL) : studio;
}

void OpenOrNavigateUrl(BrowserWindowInterface* browser,
                       const GURL& url,
                       bool new_tab) {
  if (!browser) {
    return;
  }
  if (new_tab) {
    chrome::AddTabAt(browser, url, -1, true);
    return;
  }
  if (TabStripModel* tsm = browser->GetTabStripModel()) {
    if (content::WebContents* wc = tsm->GetActiveWebContents()) {
      wc->GetController().LoadURL(url, content::Referrer(),
                                  ui::PAGE_TRANSITION_AUTO_BOOKMARK,
                                  std::string());
      return;
    }
  }
  chrome::AddTabAt(browser, url, -1, true);
}

void CreateNewCairnSpace(BrowserWindowInterface* browser) {
  if (!browser) {
    return;
  }
  TabStripModel* tsm = browser->GetTabStripModel();
  if (!tsm || !tsm->SupportsTabGroups()) {
    return;
  }
  if (auto* service =
          cairn::CairnSpacesService::GetForProfile(browser->GetProfile())) {
    service->NotifyExplicitUserSpaceAction();
  }
  chrome::AddTabAt(browser, GURL(chrome::kChromeUINewTabURL), -1, true);
  const int new_index = tsm->active_index();
  if (new_index == TabStripModel::kNoTab) {
    return;
  }
  const tab_groups::TabGroupId group_id = tsm->AddToNewGroup({new_index});
  if (TabGroupModel* group_model = tsm->group_model();
      group_model && group_model->ContainsTabGroup(group_id)) {
    const TabGroup* group = group_model->GetTabGroup(group_id);
    if (const auto* visuals = group->visual_data();
        visuals && visuals->title().empty()) {
      const size_t count = group_model->ListTabGroups().size();
      const std::u16string title = u"Space " + base::NumberToString16(count);
      tsm->ChangeTabGroupVisuals(
          group_id,
          tab_groups::TabGroupVisualData(title, visuals->color(),
                                         /*is_collapsed=*/false));
    }
  }
}

void SyncOpenCairnTabsTheme(BrowserWindowInterface* browser,
                            std::string_view effective_theme_id) {
  if (!browser) {
    return;
  }
  TabStripModel* tsm = browser->GetTabStripModel();
  if (!tsm) {
    return;
  }
  for (int i = 0; i < tsm->count(); ++i) {
    content::WebContents* wc = tsm->GetWebContentsAt(i);
    if (!wc) {
      continue;
    }
    const GURL& url = wc->GetLastCommittedURL();
    if (!url.SchemeIsFile()) {
      continue;
    }
    if (base::EndsWith(url.path(), "/home.html") ||
        base::EndsWith(url.path(), "/3d-studio.html")) {
      const GURL updated(
          AppendOrReplaceThemeParam(url.spec(), effective_theme_id));
      if (updated.is_valid() && updated != url) {
        wc->GetController().LoadURL(updated, content::Referrer(),
                                    ui::PAGE_TRANSITION_AUTO_BOOKMARK,
                                    std::string());
      }
    }
  }
}

bool LoadHandOffFlagOnBackground(base::FilePath profile_dir) {
  if (profile_dir.empty()) {
    return false;
  }
  std::error_code ec;
  return std::filesystem::exists(
      std::filesystem::path(profile_dir.value()) / kHandOffFlagFilename, ec);
}

void WriteHandOffFlagOnBackground(base::FilePath profile_dir, bool active) {
  if (profile_dir.empty()) {
    return;
  }
  std::error_code ec;
  const std::filesystem::path dir(profile_dir.value());
  const std::filesystem::path target = dir / kHandOffFlagFilename;
  if (!active) {
    std::filesystem::remove(target, ec);
    return;
  }
  std::filesystem::create_directories(dir, ec);
  if (ec) {
    return;
  }
  static std::atomic<uint64_t> seq{0};
  std::filesystem::path tmp = target;
  tmp += "." + std::to_string(seq.fetch_add(1, std::memory_order_relaxed)) +
         ".tmp";
  {
    std::ofstream out(tmp, std::ios::binary | std::ios::trunc);
    if (!out.is_open()) {
      std::filesystem::remove(tmp, ec);
      return;
    }
    out << "1\n";
    out.flush();
    if (!out.good()) {
      out.close();
      std::filesystem::remove(tmp, ec);
      return;
    }
  }
  std::filesystem::rename(tmp, target, ec);
  if (ec) {
    std::filesystem::remove(tmp, ec);
  }
}

}  // namespace

namespace cairn {

#if BUILDFLAG(IS_MAC)
GURL ResolveStartupHomeUrlForProfile(Profile* profile) {
  if (!profile || profile->IsOffTheRecord() || !profile->IsRegularProfile()) {
    return GURL();
  }
  const std::string id = GetActiveThemeId(profile->GetPath().value());
  const auto& palette = GetThemePalette(id, IsSystemDarkMode());
  return ResolveCairnAssetUrl("home.html", palette.id, /*bundle_only=*/true);
}

void ApplyStartupThemeIfUnset(Profile* profile) {
  if (!profile || profile->IsOffTheRecord() || !profile->IsRegularProfile()) {
    return;
  }
  ThemeService* theme_service = ThemeServiceFactory::GetForProfile(profile);
  // A saved extension may not have populated the theme supplier at startup.
  // User color, grayscale and light/dark choice are separate preferences.
  if (!theme_service || !theme_service->UsingDefaultTheme() ||
      theme_service->UsingExtensionTheme() ||
      theme_service->UsingPolicyTheme() ||
      !theme_service->GetThemeID().empty() ||
      theme_service->GetAutogeneratedThemeColor() != SK_ColorTRANSPARENT ||
      theme_service->GetUserColor().has_value() ||
      theme_service->GetIsGrayscale() ||
      theme_service->GetBrowserColorVariant() !=
          ui::mojom::BrowserColorVariant::kSystem ||
      theme_service->GetBrowserColorScheme() !=
          ThemeService::BrowserColorScheme::kSystem) {
    return;
  }

  const std::string id = GetActiveThemeId(profile->GetPath().value());
  // An explicit System selection follows macOS; never pin its current color.
  if (id != kSystemThemeId) {
    ApplyCinemaPalette(theme_service, GetThemePalette(id, IsSystemDarkMode()));
  }
}
#endif  // BUILDFLAG(IS_MAC)

class CairnIconButton : public views::Button {
  METADATA_HEADER(CairnIconButton, views::Button)

 public:
  enum class Kind {
    kWaystone,
    kSidebar,
    kStudio,
    kExtensions,
    kAppMenu,
  };

  CairnIconButton(PressedCallback callback, Kind kind)
      : views::Button(std::move(callback)), kind_(kind) {
    SetFocusBehavior(FocusBehavior::ACCESSIBLE_ONLY);
  }

  void SetPalette(const CairnThemePalette& palette) {
    palette_ = palette;
    SchedulePaint();
  }

  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override {
    return gfx::Size(28, 28);
  }

  void PaintButtonContents(gfx::Canvas* canvas) override {
    const gfx::RectF bounds(GetLocalBounds());
    const bool hovered = GetState() == STATE_HOVERED ||
                         GetState() == STATE_PRESSED;
    if (hovered) {
      cc::PaintFlags bg_flags;
      bg_flags.setAntiAlias(true);
      bg_flags.setColor(static_cast<SkColor>(palette_.pill_bg));
      canvas->DrawRoundRect(bounds, 7.0f, bg_flags);
    }

    const SkColor fg = static_cast<SkColor>(palette_.text);
    const SkColor accent = static_cast<SkColor>(palette_.accent);
    cc::PaintFlags stroke;
    stroke.setAntiAlias(true);
    stroke.setStyle(cc::PaintFlags::kStroke_Style);
    stroke.setStrokeWidth(1.5f);
    stroke.setColor(fg);

    switch (kind_) {
      case Kind::kWaystone: {
        cc::PaintFlags fill;
        fill.setAntiAlias(true);
        fill.setColor(static_cast<SkColor>(palette_.surface));
        gfx::RectF box(bounds);
        box.Inset(2.0f);
        canvas->DrawRoundRect(box, 6.0f, fill);

        cc::PaintFlags border;
        border.setAntiAlias(true);
        border.setStyle(cc::PaintFlags::kStroke_Style);
        border.setStrokeWidth(1.0f);
        border.setColor(static_cast<SkColor>(palette_.border));
        canvas->DrawRoundRect(box, 6.0f, border);

        // Three stacked waystone bars.
        cc::PaintFlags bar;
        bar.setAntiAlias(true);
        bar.setColor(accent);
        const float cx = bounds.CenterPoint().x();
        const float cy = bounds.CenterPoint().y();
        canvas->DrawRoundRect(gfx::RectF(cx - 3.5f, cy - 5.5f, 7.0f, 2.5f),
                              1.2f, bar);
        bar.setColor(fg);
        canvas->DrawRoundRect(gfx::RectF(cx - 5.0f, cy - 1.5f, 10.0f, 2.8f),
                              1.3f, bar);
        canvas->DrawRoundRect(gfx::RectF(cx - 6.5f, cy + 2.8f, 13.0f, 3.0f),
                              1.4f, bar);
        break;
      }
      case Kind::kSidebar: {
        gfx::RectF box(bounds);
        box.Inset(6.5f);
        canvas->DrawRoundRect(box, 2.5f, stroke);
        const float split_x = box.x() + 5.0f;
        canvas->DrawLine(gfx::PointF(split_x, box.y()),
                         gfx::PointF(split_x, box.bottom()), stroke);
        break;
      }
      case Kind::kStudio: {
        const float cx = bounds.CenterPoint().x();
        const float cy = bounds.CenterPoint().y();
        const float r = 6.5f;
        const float dx = r * 0.866f;
        const float dy = r * 0.5f;
        const gfx::PointF top(cx, cy - r);
        const gfx::PointF tr(cx + dx, cy - dy);
        const gfx::PointF br(cx + dx, cy + dy);
        const gfx::PointF bot(cx, cy + r);
        const gfx::PointF bl(cx - dx, cy + dy);
        const gfx::PointF tl(cx - dx, cy - dy);
        const gfx::PointF mid(cx, cy);
        canvas->DrawLine(top, tr, stroke);
        canvas->DrawLine(tr, br, stroke);
        canvas->DrawLine(br, bot, stroke);
        canvas->DrawLine(bot, bl, stroke);
        canvas->DrawLine(bl, tl, stroke);
        canvas->DrawLine(tl, top, stroke);
        canvas->DrawLine(tl, mid, stroke);
        canvas->DrawLine(tr, mid, stroke);
        canvas->DrawLine(mid, bot, stroke);
        break;
      }
      case Kind::kExtensions: {
        // Minimal plugin/puzzle glyph: rounded square + top & right nubs.
        const float cx = bounds.CenterPoint().x();
        const float cy = bounds.CenterPoint().y();
        const gfx::RectF piece(cx - 5.5f, cy - 4.0f, 10.0f, 10.0f);
        canvas->DrawRoundRect(piece, 2.0f, stroke);
        canvas->DrawCircle(gfx::PointF(cx - 0.5f, cy - 5.5f), 2.0f, stroke);
        canvas->DrawCircle(gfx::PointF(cx + 6.0f, cy + 1.0f), 2.0f, stroke);
        break;
      }
      case Kind::kAppMenu: {
        cc::PaintFlags dot;
        dot.setAntiAlias(true);
        dot.setColor(fg);
        const float cx = bounds.CenterPoint().x();
        const float cy = bounds.CenterPoint().y();
        canvas->DrawCircle(gfx::PointF(cx, cy - 4.5f), 1.5f, dot);
        canvas->DrawCircle(gfx::PointF(cx, cy), 1.5f, dot);
        canvas->DrawCircle(gfx::PointF(cx, cy + 4.5f), 1.5f, dot);
        break;
      }
    }
  }

 private:
  const Kind kind_;
  CairnThemePalette palette_ = GetThemePalette(kDefaultThemeId);
};

BEGIN_METADATA(CairnIconButton)
END_METADATA

class CairnSpacePillButton : public views::Button {
  METADATA_HEADER(CairnSpacePillButton, views::Button)

 public:
  explicit CairnSpacePillButton(PressedCallback callback)
      : views::Button(std::move(callback)) {
    SetFocusBehavior(FocusBehavior::ACCESSIBLE_ONLY);
  }

  void UpdateContent(const std::u16string& title,
                     SkColor dot_color,
                     const CairnThemePalette& palette) {
    title_ = title;
    dot_color_ = dot_color;
    palette_ = palette;
    PreferredSizeChanged();
    SchedulePaint();
  }

  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override {
    const gfx::FontList font;
    const int title_w = std::clamp(
        gfx::Canvas::GetStringWidth(title_, font), 28, 120);
    // Padding + dot + gap + title + gap + SHARED badge + gap + chevron + pad.
    return gfx::Size(10 + 8 + 6 + title_w + 8 + 44 + 10 + 8 + 10, 26);
  }

  void PaintButtonContents(gfx::Canvas* canvas) override {
    gfx::RectF rect(GetLocalBounds());
    rect.Inset(0.5f);
    const float radius = rect.height() * 0.5f;

    cc::PaintFlags bg;
    bg.setAntiAlias(true);
    bg.setColor(static_cast<SkColor>(
        GetState() == STATE_HOVERED ? palette_.pill_bg : palette_.surface));
    canvas->DrawRoundRect(rect, radius, bg);

    cc::PaintFlags border;
    border.setAntiAlias(true);
    border.setStyle(cc::PaintFlags::kStroke_Style);
    border.setStrokeWidth(1.0f);
    border.setColor(static_cast<SkColor>(palette_.border));
    canvas->DrawRoundRect(rect, radius, border);

    // Status dot.
    cc::PaintFlags dot;
    dot.setAntiAlias(true);
    dot.setColor(dot_color_);
    const float cy = rect.CenterPoint().y();
    canvas->DrawCircle(gfx::PointF(rect.x() + 13.0f, cy), 3.5f, dot);

    // Space title.
    const gfx::FontList font;
    const int text_x = 23;
    const int shared_w = 44;
    const int chevron_w = 22;
    const int title_w =
        std::max(10, width() - text_x - shared_w - chevron_w - 10);
    canvas->DrawStringRectWithFlags(
        title_, font, static_cast<SkColor>(palette_.text),
        gfx::Rect(text_x, 0, title_w, height()),
        gfx::Canvas::TEXT_ALIGN_LEFT);

    // SHARED micro-badge.
    const gfx::FontList badge_font = font.DeriveWithSizeDelta(-3);
    const gfx::RectF badge_rect(width() - chevron_w - shared_w - 4, 5.0f,
                                shared_w, height() - 10.0f);
    cc::PaintFlags badge_bg;
    badge_bg.setAntiAlias(true);
    badge_bg.setColor(static_cast<SkColor>(palette_.pill_bg));
    canvas->DrawRoundRect(badge_rect, 4.0f, badge_bg);
    canvas->DrawStringRectWithFlags(
        u"SHARED", badge_font, static_cast<SkColor>(palette_.muted),
        gfx::ToEnclosedRect(badge_rect), gfx::Canvas::TEXT_ALIGN_CENTER);

    // Dropdown chevron.
    cc::PaintFlags chev;
    chev.setAntiAlias(true);
    chev.setStyle(cc::PaintFlags::kStroke_Style);
    chev.setStrokeWidth(1.3f);
    chev.setColor(static_cast<SkColor>(palette_.muted));
    const float cx = width() - 13.0f;
    canvas->DrawLine(gfx::PointF(cx - 3.0f, cy - 1.5f),
                     gfx::PointF(cx, cy + 2.0f), chev);
    canvas->DrawLine(gfx::PointF(cx, cy + 2.0f),
                     gfx::PointF(cx + 3.0f, cy - 1.5f), chev);
  }

 private:
  std::u16string title_ = u"Default";
  SkColor dot_color_ = 0xFFB45309;
  CairnThemePalette palette_ = GetThemePalette(kDefaultThemeId);
};

BEGIN_METADATA(CairnSpacePillButton)
END_METADATA

class CairnHandOffPillButton : public views::Button {
  METADATA_HEADER(CairnHandOffPillButton, views::Button)

 public:
  explicit CairnHandOffPillButton(PressedCallback callback)
      : views::Button(std::move(callback)) {
    SetFocusBehavior(FocusBehavior::ACCESSIBLE_ONLY);
  }

  void UpdateState(bool active, const CairnThemePalette& palette) {
    active_ = active;
    palette_ = palette;
    SchedulePaint();
  }

  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override {
    return gfx::Size(82, 26);
  }

  void PaintButtonContents(gfx::Canvas* canvas) override {
    constexpr SkColor kAmber = 0xFFF5B041;
    gfx::RectF rect(GetLocalBounds());
    rect.Inset(0.5f);
    const float radius = rect.height() * 0.5f;

    cc::PaintFlags bg;
    bg.setAntiAlias(true);
    bg.setColor(static_cast<SkColor>(
        GetState() == STATE_HOVERED ? palette_.pill_bg : palette_.surface));
    canvas->DrawRoundRect(rect, radius, bg);

    cc::PaintFlags border;
    border.setAntiAlias(true);
    border.setStyle(cc::PaintFlags::kStroke_Style);
    border.setStrokeWidth(1.0f);
    border.setColor(active_ ? kAmber : static_cast<SkColor>(palette_.border));
    canvas->DrawRoundRect(rect, radius, border);

    cc::PaintFlags dot;
    dot.setAntiAlias(true);
    dot.setColor(active_ ? kAmber : static_cast<SkColor>(palette_.muted));
    canvas->DrawCircle(gfx::PointF(rect.x() + 13.0f, rect.CenterPoint().y()),
                       3.5f, dot);

    const gfx::FontList font;
    canvas->DrawStringRectWithFlags(
        u"HandOff", font,
        active_ ? kAmber : static_cast<SkColor>(palette_.text),
        gfx::Rect(22, 0, width() - 28, height()),
        gfx::Canvas::TEXT_ALIGN_LEFT);
  }

 private:
  bool active_ = false;
  CairnThemePalette palette_ = GetThemePalette(kDefaultThemeId);
};

BEGIN_METADATA(CairnHandOffPillButton)
END_METADATA

class CairnThemeOrbButton : public views::Button {
  METADATA_HEADER(CairnThemeOrbButton, views::Button)

 public:
  explicit CairnThemeOrbButton(PressedCallback callback)
      : views::Button(std::move(callback)) {
    SetFocusBehavior(FocusBehavior::ACCESSIBLE_ONLY);
  }

  void SetPalette(const CairnThemePalette& palette) {
    palette_ = palette;
    SchedulePaint();
  }

  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override {
    return gfx::Size(26, 26);
  }

  void PaintButtonContents(gfx::Canvas* canvas) override {
    const gfx::PointF center = gfx::RectF(GetLocalBounds()).CenterPoint();
    constexpr float kRadius = 10.0f;  // 20px diameter orb.

    const SkColor4f colors[3] = {
        SkColor4f::FromColor(static_cast<SkColor>(palette_.orb_inner)),
        SkColor4f::FromColor(static_cast<SkColor>(palette_.surface)),
        SkColor4f::FromColor(static_cast<SkColor>(palette_.orb_outer)),
    };
    const SkScalar pos[3] = {0.0f, 0.6f, 1.0f};
    auto shader = cc::PaintShader::MakeRadialGradient(
        SkPoint::Make(center.x() - kRadius * 0.35f,
                      center.y() - kRadius * 0.35f),
        kRadius * 1.15f, colors, pos, 3, SkTileMode::kClamp);

    cc::PaintFlags fill;
    fill.setAntiAlias(true);
    fill.setShader(std::move(shader));
    canvas->DrawCircle(center, kRadius, fill);

    cc::PaintFlags ring;
    ring.setAntiAlias(true);
    ring.setStyle(cc::PaintFlags::kStroke_Style);
    ring.setStrokeWidth(1.0f);
    ring.setColor(static_cast<SkColor>(palette_.border));
    canvas->DrawCircle(center, kRadius - 0.5f, ring);
  }

 private:
  CairnThemePalette palette_ = GetThemePalette(kDefaultThemeId);
};

BEGIN_METADATA(CairnThemeOrbButton)
END_METADATA

}  // namespace cairn

// -----------------------------------------------------------------------------
// CairnLeadingToolbarControls
// -----------------------------------------------------------------------------

CairnLeadingToolbarControls::CairnLeadingToolbarControls(
    BrowserWindowInterface* browser,
    base::RepeatingClosure toggle_sidebar_cb)
    : browser_(browser), toggle_sidebar_cb_(std::move(toggle_sidebar_cb)) {
  auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kHorizontal, gfx::Insets::VH(0, 4), 6));
  layout->set_cross_axis_alignment(
      views::BoxLayout::CrossAxisAlignment::kCenter);

  waystone_button_ = AddChildView(std::make_unique<cairn::CairnIconButton>(
      base::BindRepeating(&CairnLeadingToolbarControls::OnWaystonePressed,
                          base::Unretained(this)),
      cairn::CairnIconButton::Kind::kWaystone));
  waystone_button_->SetTooltipText(u"Cairn Command Deck");
  waystone_button_->SetAccessibleName(u"Cairn Command Deck");

  space_pill_button_ = AddChildView(std::make_unique<cairn::CairnSpacePillButton>(
      base::BindRepeating(&CairnLeadingToolbarControls::OnSpacePillPressed,
                          base::Unretained(this))));
  space_pill_button_->SetTooltipText(u"Switch Cairn Space");
  space_pill_button_->SetAccessibleName(u"Active Cairn Space");

  if (browser_) {
    if (TabStripModel* tsm = browser_->GetTabStripModel()) {
      observed_tab_strip_model_ = tsm;
      observed_tab_strip_model_->AddObserver(this);
    }
  }
  RefreshTheme();
}

CairnLeadingToolbarControls::~CairnLeadingToolbarControls() {
  if (observed_tab_strip_model_) {
    observed_tab_strip_model_->RemoveObserver(this);
    observed_tab_strip_model_ = nullptr;
  }
}

void CairnLeadingToolbarControls::RefreshTheme() {
  UpdateActiveSpaceState();
}

void CairnLeadingToolbarControls::OnThemeChanged() {
  views::View::OnThemeChanged();
  RefreshTheme();
}

void CairnLeadingToolbarControls::OnTabStripModelChanged(
    TabStripModel* tab_strip_model,
    const TabStripModelChange& change,
    const TabStripSelectionChange& selection) {
  if (selection.active_tab_changed() ||
      change.type() != TabStripModelChange::kSelectionOnly) {
    UpdateActiveSpaceState();
  }
}

void CairnLeadingToolbarControls::TabGroupedStateChanged(
    TabStripModel* tab_strip_model,
    std::optional<tab_groups::TabGroupId> old_group,
    std::optional<tab_groups::TabGroupId> new_group,
    tabs::TabInterface* tab,
    int index) {
  UpdateActiveSpaceState();
}

void CairnLeadingToolbarControls::OnTabGroupChanged(
    const TabGroupChange& change) {
  UpdateActiveSpaceState();
}

void CairnLeadingToolbarControls::OnTabStripModelDestroyed(
    TabStripModel* tab_strip_model) {
  if (observed_tab_strip_model_ == tab_strip_model) {
    observed_tab_strip_model_->RemoveObserver(this);
    observed_tab_strip_model_ = nullptr;
  }
  browser_ = nullptr;
}

bool CairnLeadingToolbarControls::IsCommandIdChecked(int command_id) const {
  if (command_id == kCmdArchiveToggleAuto && browser_) {
    if (auto* service =
            cairn::CairnSpacesService::GetForProfile(browser_->GetProfile())) {
      return service->archive_store().auto_archive_enabled();
    }
    return false;
  }
  if (command_id >= kCmdSpaceBase &&
      command_id < kCmdSpaceBase + static_cast<int>(menu_group_ids_.size())) {
    const size_t idx = static_cast<size_t>(command_id - kCmdSpaceBase);
    return active_group_id_.has_value() &&
           *active_group_id_ == menu_group_ids_[idx];
  }
  return false;
}

void CairnLeadingToolbarControls::ExecuteCommand(int command_id,
                                                 int event_flags) {
  if (!browser_) {
    return;
  }
  if (command_id == kCmdArchiveSaveStrict ||
      command_id == kCmdArchiveSaveWithHomepages) {
    if (auto* service =
            cairn::CairnSpacesService::GetForProfile(browser_->GetProfile())) {
      service->NotifyExplicitUserSpaceAction();
      service->SaveManualSpaceSnapshot(
          browser_, active_group_id_, /*name=*/"",
          /*fallback=*/command_id == kCmdArchiveSaveWithHomepages,
          /*titles=*/true);
    }
    return;
  }
  if (command_id == kCmdArchiveToggleAuto) {
    if (auto* service =
            cairn::CairnSpacesService::GetForProfile(browser_->GetProfile())) {
      service->NotifyExplicitUserSpaceAction();
      service->SetAutoArchiveEnabled(
          !service->archive_store().auto_archive_enabled());
    }
    return;
  }
  if (command_id >= kCmdArchiveRestoreBase &&
      command_id < kCmdArchiveRestoreBase +
                       static_cast<int>(menu_snapshot_ids_.size())) {
    const size_t idx = static_cast<size_t>(command_id - kCmdArchiveRestoreBase);
    if (auto* service =
            cairn::CairnSpacesService::GetForProfile(browser_->GetProfile())) {
      service->NotifyExplicitUserSpaceAction();
      service->RestoreArchiveSnapshot(browser_, menu_snapshot_ids_[idx],
                                      /*open_in_new_space=*/true);
    }
    return;
  }
  if (command_id >= kCmdSpaceBase &&
      command_id < kCmdSpaceBase + static_cast<int>(menu_group_ids_.size())) {
    const size_t idx = static_cast<size_t>(command_id - kCmdSpaceBase);
    const tab_groups::TabGroupId target_id = menu_group_ids_[idx];
    TabStripModel* tsm = browser_->GetTabStripModel();
    TabGroupModel* gm = tsm ? tsm->group_model() : nullptr;
    if (tsm && gm && gm->ContainsTabGroup(target_id)) {
      TabGroup* group = gm->GetTabGroup(target_id);
      if (const auto* visuals = group->visual_data();
          visuals && visuals->is_collapsed()) {
        tsm->ChangeTabGroupVisuals(
            target_id,
            tab_groups::TabGroupVisualData(visuals->title(), visuals->color(),
                                           /*is_collapsed=*/false));
      }
      const gfx::Range tabs = group->ListTabs();
      if (!tabs.is_empty()) {
        tsm->ActivateTabAt(
            static_cast<int>(tabs.start()),
            TabStripUserGestureDetails(
                TabStripUserGestureDetails::GestureType::kMouse));
      }
    }
    return;
  }
  if (command_id == kCmdNewSpace) {
    CreateNewCairnSpace(browser_);
  } else if (command_id == kCmdToggleSidebar) {
    if (toggle_sidebar_cb_) {
      toggle_sidebar_cb_.Run();
    }
  } else if (command_id == kCmdImportChrome) {
    chrome::ShowImportDialog(browser_);
  }
}

void CairnLeadingToolbarControls::UpdateActiveSpaceState() {
  const cairn::CairnThemePalette& palette =
      ResolveActivePalette(browser_, &active_theme_id_);
  if (waystone_button_) {
    waystone_button_->SetPalette(palette);
  }

  std::u16string title = u"Default";
  SkColor dot_color = static_cast<SkColor>(palette.dot);
  active_group_id_.reset();

  if (browser_) {
    if (TabStripModel* tsm = browser_->GetTabStripModel();
        tsm && tsm->SupportsTabGroups()) {
      const int active_index = tsm->active_index();
      if (active_index != TabStripModel::kNoTab) {
        active_group_id_ = tsm->GetTabGroupForTab(active_index);
      }
      TabGroupModel* gm = tsm->group_model();
      if (active_group_id_.has_value() && gm &&
          gm->ContainsTabGroup(*active_group_id_)) {
        const TabGroup* group = gm->GetTabGroup(*active_group_id_);
        const auto* visuals = group->visual_data();
        if (visuals && !visuals->title().empty()) {
          title = visuals->title();
        } else {
          title = u"Space";
        }
        if (const ui::ColorProvider* cp = GetColorProvider(); cp && visuals) {
          dot_color = cp->GetColor(
              GetTabGroupTabStripColorId(visuals->color(), /*active=*/true));
        }
      }
    }
  }

  if (space_pill_button_) {
    space_pill_button_->UpdateContent(title, dot_color, palette);
  }
}

void CairnLeadingToolbarControls::OnWaystonePressed() {
  const cairn::CairnThemePalette& palette =
      ResolveActivePalette(browser_, &active_theme_id_);
  OpenOrNavigateUrl(browser_, ResolveCairnHomeUrl(palette.id),
                    /*new_tab=*/false);
}

void CairnLeadingToolbarControls::OnSpacePillPressed() {
  if (!browser_ || !space_pill_button_) {
    return;
  }
  space_menu_runner_.reset();
  archive_submenu_model_.reset();
  space_menu_model_ = std::make_unique<ui::SimpleMenuModel>(this);
  menu_group_ids_.clear();
  menu_snapshot_ids_.clear();

  if (TabStripModel* tsm = browser_->GetTabStripModel();
      tsm && tsm->SupportsTabGroups() && tsm->group_model()) {
    TabGroupModel* gm = tsm->group_model();
    const auto groups = gm->ListTabGroups();
    for (size_t i = 0; i < groups.size(); ++i) {
      const tab_groups::TabGroupId& gid = groups[i];
      if (!gm->ContainsTabGroup(gid)) {
        continue;
      }
      const TabGroup* group = gm->GetTabGroup(gid);
      const auto* visuals = group->visual_data();
      std::u16string label =
          (visuals && !visuals->title().empty())
              ? visuals->title()
              : (u"Space " + base::NumberToString16(i + 1));
      const int cmd_id =
          kCmdSpaceBase + static_cast<int>(menu_group_ids_.size());
      menu_group_ids_.push_back(gid);
      space_menu_model_->AddCheckItem(cmd_id, label);
    }
    if (!menu_group_ids_.empty()) {
      space_menu_model_->AddSeparator(ui::NORMAL_SEPARATOR);
    }
  }

  space_menu_model_->AddItem(kCmdNewSpace, u"+ New Space");
  space_menu_model_->AddItem(kCmdToggleSidebar, u"Toggle Space Sidebar");
  if (auto* service =
          cairn::CairnSpacesService::GetForProfile(browser_->GetProfile())) {
    space_menu_model_->AddSeparator(ui::NORMAL_SEPARATOR);
    const auto strict_preview = service->PreviewSpaceSnapshot(
        browser_, active_group_id_, /*fallback=*/false, /*titles=*/true);
    space_menu_model_->AddItem(
        kCmdArchiveSaveStrict,
        FormatArchivePreviewLabel(u"Save Session Snapshot", strict_preview));
    const auto home_preview = service->PreviewSpaceSnapshot(
        browser_, active_group_id_, /*fallback=*/true, /*titles=*/true);
    space_menu_model_->AddItem(
        kCmdArchiveSaveWithHomepages,
        FormatArchivePreviewLabel(u"Save Snapshot (+ Site Homepages)",
                                  home_preview));

    archive_submenu_model_ = std::make_unique<ui::SimpleMenuModel>(this);
    const auto& snaps = service->archive_store().snapshots();
    for (size_t i = snaps.size(); i > 0; --i) {
      const auto& snap = snaps[i - 1];
      const int cmd_id = kCmdArchiveRestoreBase +
                         static_cast<int>(menu_snapshot_ids_.size());
      menu_snapshot_ids_.push_back(snap.id);
      archive_submenu_model_->AddItem(
          cmd_id, FormatSnapshotMenuLabel(snap, snaps.size() - i));
      if (menu_snapshot_ids_.size() >= 25) {
        break;
      }
    }
    if (menu_snapshot_ids_.empty()) {
      archive_submenu_model_->AddItem(0, u"No saved sessions yet");
      archive_submenu_model_->SetEnabledAt(0, false);
    }
    archive_submenu_model_->AddSeparator(ui::NORMAL_SEPARATOR);
    archive_submenu_model_->AddCheckItem(kCmdArchiveToggleAuto,
                                         u"Auto-Archive AI Sessions (14d)");
    space_menu_model_->AddSubMenu(
        0,
        u"Saved Sessions (" + base::NumberToString16(snaps.size()) + u")",
        archive_submenu_model_.get());
  }
  space_menu_model_->AddSeparator(ui::NORMAL_SEPARATOR);
  space_menu_model_->AddItem(kCmdImportChrome, u"Import from Chrome...");

  space_menu_runner_ = std::make_unique<views::MenuRunner>(
      space_menu_model_.get(), views::MenuRunner::HAS_MNEMONICS);
  space_menu_runner_->RunMenuAt(
      GetWidget(), nullptr, space_pill_button_->GetBoundsInScreen(),
      views::MenuAnchorPosition::kTopLeft, ui::mojom::MenuSourceType::kMouse);
}

// -----------------------------------------------------------------------------
// CairnTrailingToolbarControls
// -----------------------------------------------------------------------------

CairnTrailingToolbarControls::CairnTrailingToolbarControls(
    BrowserWindowInterface* browser,
    base::RepeatingClosure toggle_sidebar_cb,
    base::RepeatingClosure on_theme_changed_cb)
    : browser_(browser),
      toggle_sidebar_cb_(std::move(toggle_sidebar_cb)),
      on_theme_changed_cb_(std::move(on_theme_changed_cb)),
      persist_enabled_(browser && browser->GetProfile() &&
                       !browser->GetProfile()->IsOffTheRecord()),
      io_task_runner_(base::ThreadPool::CreateSequencedTaskRunner(
          {base::MayBlock(), base::TaskPriority::BEST_EFFORT,
           base::TaskShutdownBehavior::BLOCK_SHUTDOWN})) {
  if (browser_ && browser_->GetProfile()) {
    profile_dir_ = browser_->GetProfile()->GetPath();
  }

  auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kHorizontal, gfx::Insets::VH(0, 4), 4));
  layout->set_cross_axis_alignment(
      views::BoxLayout::CrossAxisAlignment::kCenter);

  handoff_button_ = AddChildView(std::make_unique<cairn::CairnHandOffPillButton>(
      base::BindRepeating(&CairnTrailingToolbarControls::OnHandOffPressed,
                          base::Unretained(this))));
  handoff_button_->SetTooltipText(u"Toggle Agent HandOff");
  handoff_button_->SetAccessibleName(u"Agent HandOff");

  sidebar_button_ = AddChildView(std::make_unique<cairn::CairnIconButton>(
      base::BindRepeating(&CairnTrailingToolbarControls::OnSidebarTogglePressed,
                          base::Unretained(this)),
      cairn::CairnIconButton::Kind::kSidebar));
  sidebar_button_->SetTooltipText(u"Toggle Space Sidebar");
  sidebar_button_->SetAccessibleName(u"Toggle Space Sidebar");

  studio_button_ = AddChildView(std::make_unique<cairn::CairnIconButton>(
      base::BindRepeating(&CairnTrailingToolbarControls::OnStudioQuickPressed,
                          base::Unretained(this)),
      cairn::CairnIconButton::Kind::kStudio));
  studio_button_->SetTooltipText(u"Open Cairn 3D Studio");
  studio_button_->SetAccessibleName(u"Cairn 3D Studio");

  extensions_button_ = AddChildView(std::make_unique<cairn::CairnIconButton>(
      base::BindRepeating(&CairnTrailingToolbarControls::OnExtensionsPressed,
                          base::Unretained(this)),
      cairn::CairnIconButton::Kind::kExtensions));
  extensions_button_->SetTooltipText(u"Extensions & Plugins");
  extensions_button_->SetAccessibleName(u"Extensions & Plugins");

  theme_orb_button_ = AddChildView(std::make_unique<cairn::CairnThemeOrbButton>(
      base::BindRepeating(&CairnTrailingToolbarControls::OnThemeOrbPressed,
                          base::Unretained(this))));
  theme_orb_button_->SetTooltipText(u"Cinema Studio Theme");
  theme_orb_button_->SetAccessibleName(u"Cinema Studio Theme");

  app_menu_button_ = AddChildView(std::make_unique<cairn::CairnIconButton>(
      base::BindRepeating(&CairnTrailingToolbarControls::OnAppMenuPressed,
                          base::Unretained(this)),
      cairn::CairnIconButton::Kind::kAppMenu));
  app_menu_button_->SetTooltipText(u"Cairn Menu");
  app_menu_button_->SetAccessibleName(u"Cairn Menu");

#if BUILDFLAG(IS_MAC)
  if (browser_) {
    cairn::ApplyStartupThemeIfUnset(browser_->GetProfile());
  }
#endif
  RefreshTheme();

  if (persist_enabled_ && !profile_dir_.empty()) {
    io_task_runner_->PostTaskAndReplyWithResult(
        FROM_HERE, base::BindOnce(&LoadHandOffFlagOnBackground, profile_dir_),
        base::BindOnce(&CairnTrailingToolbarControls::OnHandOffLoaded,
                       weak_factory_.GetWeakPtr()));
  }
}

CairnTrailingToolbarControls::~CairnTrailingToolbarControls() = default;

void CairnTrailingToolbarControls::RefreshTheme() {
  const cairn::CairnThemePalette& palette =
      ResolveActivePalette(browser_, &active_theme_id_);
  if (handoff_button_) {
    handoff_button_->UpdateState(handoff_active_, palette);
  }
  if (sidebar_button_) {
    sidebar_button_->SetPalette(palette);
  }
  if (studio_button_) {
    studio_button_->SetPalette(palette);
  }
  if (extensions_button_) {
    extensions_button_->SetPalette(palette);
  }
  if (theme_orb_button_) {
    theme_orb_button_->SetPalette(palette);
  }
  if (app_menu_button_) {
    app_menu_button_->SetPalette(palette);
  }
}

void CairnTrailingToolbarControls::OnThemeChanged() {
  views::View::OnThemeChanged();
  RefreshTheme();
}

void CairnTrailingToolbarControls::OnHandOffLoaded(bool active) {
  handoff_active_ = active;
  RefreshTheme();
}

void CairnTrailingToolbarControls::OnHandOffPressed() {
  handoff_active_ = !handoff_active_;
  RefreshTheme();
  if (persist_enabled_ && !profile_dir_.empty()) {
    io_task_runner_->PostTask(
        FROM_HERE, base::BindOnce(&WriteHandOffFlagOnBackground, profile_dir_,
                                  handoff_active_));
  }
}

void CairnTrailingToolbarControls::OnSidebarTogglePressed() {
  if (toggle_sidebar_cb_) {
    toggle_sidebar_cb_.Run();
  }
}

void CairnTrailingToolbarControls::OnStudioQuickPressed() {
  const cairn::CairnThemePalette& palette =
      ResolveActivePalette(browser_, &active_theme_id_);
  OpenOrNavigateUrl(browser_, ResolveCairnStudioUrl(palette.id),
                    /*new_tab=*/true);
}

void CairnTrailingToolbarControls::OnExtensionsPressed() {
  if (browser_) {
    chrome::ShowExtensions(browser_, "");
  }
}

void CairnTrailingToolbarControls::OnThemeOrbPressed() {
  if (!theme_orb_button_) {
    return;
  }
  menu_runner_.reset();
  theme_submenu_model_.reset();
  menu_model_ = std::make_unique<ui::SimpleMenuModel>(this);

  const auto& palettes = cairn::GetAllThemePalettes();
  for (size_t i = 0; i < palettes.size(); ++i) {
    menu_model_->AddCheckItem(kCmdThemeBase + static_cast<int>(i),
                              base::UTF8ToUTF16(palettes[i].display_name));
  }
  menu_model_->AddSeparator(ui::NORMAL_SEPARATOR);
  menu_model_->AddCheckItem(kCmdThemeSystem, u"System");

  menu_runner_ = std::make_unique<views::MenuRunner>(
      menu_model_.get(), views::MenuRunner::HAS_MNEMONICS);
  menu_runner_->RunMenuAt(
      GetWidget(), nullptr, theme_orb_button_->GetBoundsInScreen(),
      views::MenuAnchorPosition::kTopRight, ui::mojom::MenuSourceType::kMouse);
}

void CairnTrailingToolbarControls::OnAppMenuPressed() {
  if (!browser_ || !app_menu_button_) {
    return;
  }
  menu_runner_.reset();
  archive_submenu_model_.reset();
  app_snapshot_ids_.clear();
  menu_model_ = std::make_unique<ui::SimpleMenuModel>(this);
  theme_submenu_model_ = std::make_unique<ui::SimpleMenuModel>(this);

  const auto& palettes = cairn::GetAllThemePalettes();
  for (size_t i = 0; i < palettes.size(); ++i) {
    theme_submenu_model_->AddCheckItem(
        kCmdThemeBase + static_cast<int>(i),
        base::UTF8ToUTF16(palettes[i].display_name));
  }
  theme_submenu_model_->AddSeparator(ui::NORMAL_SEPARATOR);
  theme_submenu_model_->AddCheckItem(kCmdThemeSystem, u"System");

  menu_model_->AddItem(kCmdAppCommandDeck, u"Command Deck");
  menu_model_->AddItem(kCmdAppStudio3d, u"3D Studio");
  menu_model_->AddItem(kCmdAppExtensions, u"Extensions & Plugins");
  menu_model_->AddSeparator(ui::NORMAL_SEPARATOR);
  menu_model_->AddItem(kCmdAppNewSpace, u"New Space");
  menu_model_->AddItem(kCmdAppToggleSidebar, u"Toggle Space Sidebar");
  if (auto* service =
          cairn::CairnSpacesService::GetForProfile(browser_->GetProfile())) {
    archive_submenu_model_ = std::make_unique<ui::SimpleMenuModel>(this);
    const auto strict_preview = service->PreviewSpaceSnapshot(
        browser_, std::nullopt, /*fallback=*/false, /*titles=*/true);
    archive_submenu_model_->AddItem(
        kCmdAppArchiveSaveStrict,
        FormatArchivePreviewLabel(u"Save Window Snapshot", strict_preview));
    const auto home_preview = service->PreviewSpaceSnapshot(
        browser_, std::nullopt, /*fallback=*/true, /*titles=*/true);
    archive_submenu_model_->AddItem(
        kCmdAppArchiveSaveWithHomepages,
        FormatArchivePreviewLabel(u"Save Window (+ Site Homepages)",
                                  home_preview));
    archive_submenu_model_->AddSeparator(ui::NORMAL_SEPARATOR);
    const auto& snaps = service->archive_store().snapshots();
    for (size_t i = snaps.size(); i > 0; --i) {
      const auto& snap = snaps[i - 1];
      const int cmd_id = kCmdAppArchiveRestoreBase +
                         static_cast<int>(app_snapshot_ids_.size());
      app_snapshot_ids_.push_back(snap.id);
      archive_submenu_model_->AddItem(
          cmd_id, FormatSnapshotMenuLabel(snap, snaps.size() - i));
      if (app_snapshot_ids_.size() >= 25) {
        break;
      }
    }
    if (app_snapshot_ids_.empty()) {
      archive_submenu_model_->AddItem(0, u"No saved sessions yet");
      archive_submenu_model_->SetEnabledAt(0, false);
    }
    archive_submenu_model_->AddSeparator(ui::NORMAL_SEPARATOR);
    archive_submenu_model_->AddCheckItem(kCmdAppArchiveToggleAuto,
                                         u"Auto-Archive AI Sessions (14d)");
    menu_model_->AddSubMenu(
        0,
        u"Saved Sessions (" + base::NumberToString16(snaps.size()) + u")",
        archive_submenu_model_.get());
  }
  menu_model_->AddItem(kCmdAppImportChrome, u"Import from Chrome...");
  menu_model_->AddSeparator(ui::NORMAL_SEPARATOR);
  menu_model_->AddSubMenu(0, u"Studio Theme", theme_submenu_model_.get());
  menu_model_->AddSeparator(ui::NORMAL_SEPARATOR);
  menu_model_->AddItem(kCmdAppBookmarks, u"Bookmarks");
  menu_model_->AddItem(kCmdAppHistory, u"History");
  menu_model_->AddItem(kCmdAppDownloads, u"Downloads");
  menu_model_->AddItem(kCmdAppSettings, u"Settings");
  menu_model_->AddItem(kCmdAppAbout, u"About Cairn v3.0.0");

  menu_runner_ = std::make_unique<views::MenuRunner>(
      menu_model_.get(), views::MenuRunner::HAS_MNEMONICS);
  menu_runner_->RunMenuAt(
      GetWidget(), nullptr, app_menu_button_->GetBoundsInScreen(),
      views::MenuAnchorPosition::kTopRight, ui::mojom::MenuSourceType::kMouse);
}

bool CairnTrailingToolbarControls::IsCommandIdChecked(int command_id) const {
  if (command_id == kCmdAppArchiveToggleAuto && browser_) {
    if (auto* service =
            cairn::CairnSpacesService::GetForProfile(browser_->GetProfile())) {
      return service->archive_store().auto_archive_enabled();
    }
    return false;
  }
  if (command_id == kCmdThemeSystem) {
    return active_theme_id_ == cairn::kSystemThemeId;
  }
  const auto& palettes = cairn::GetAllThemePalettes();
  if (command_id >= kCmdThemeBase &&
      command_id < kCmdThemeBase + static_cast<int>(palettes.size())) {
    const size_t idx = static_cast<size_t>(command_id - kCmdThemeBase);
    return active_theme_id_ == palettes[idx].id;
  }
  return false;
}

void CairnTrailingToolbarControls::ExecuteCommand(int command_id,
                                                  int event_flags) {
  if (!browser_) {
    return;
  }
  if (command_id == kCmdAppArchiveSaveStrict ||
      command_id == kCmdAppArchiveSaveWithHomepages) {
    if (auto* service =
            cairn::CairnSpacesService::GetForProfile(browser_->GetProfile())) {
      service->NotifyExplicitUserSpaceAction();
      service->SaveManualSpaceSnapshot(
          browser_, std::nullopt, /*name=*/"",
          /*fallback=*/command_id == kCmdAppArchiveSaveWithHomepages,
          /*titles=*/true);
    }
    return;
  }
  if (command_id == kCmdAppArchiveToggleAuto) {
    if (auto* service =
            cairn::CairnSpacesService::GetForProfile(browser_->GetProfile())) {
      service->NotifyExplicitUserSpaceAction();
      service->SetAutoArchiveEnabled(
          !service->archive_store().auto_archive_enabled());
    }
    return;
  }
  if (command_id >= kCmdAppArchiveRestoreBase &&
      command_id < kCmdAppArchiveRestoreBase +
                       static_cast<int>(app_snapshot_ids_.size())) {
    const size_t idx =
        static_cast<size_t>(command_id - kCmdAppArchiveRestoreBase);
    if (auto* service =
            cairn::CairnSpacesService::GetForProfile(browser_->GetProfile())) {
      service->NotifyExplicitUserSpaceAction();
      service->RestoreArchiveSnapshot(browser_, app_snapshot_ids_[idx],
                                      /*open_in_new_space=*/true);
    }
    return;
  }
  if (command_id == kCmdThemeSystem) {
    ApplySelectedTheme(cairn::kSystemThemeId);
    return;
  }
  const auto& palettes = cairn::GetAllThemePalettes();
  if (command_id >= kCmdThemeBase &&
      command_id < kCmdThemeBase + static_cast<int>(palettes.size())) {
    const size_t idx = static_cast<size_t>(command_id - kCmdThemeBase);
    ApplySelectedTheme(palettes[idx].id);
    return;
  }

  const cairn::CairnThemePalette& palette =
      ResolveActivePalette(browser_, &active_theme_id_);
  switch (command_id) {
    case kCmdAppCommandDeck:
      OpenOrNavigateUrl(browser_, ResolveCairnHomeUrl(palette.id),
                        /*new_tab=*/false);
      break;
    case kCmdAppStudio3d:
      OpenOrNavigateUrl(browser_, ResolveCairnStudioUrl(palette.id),
                        /*new_tab=*/true);
      break;
    case kCmdAppExtensions:
      chrome::ShowExtensions(browser_, "");
      break;
    case kCmdAppNewSpace:
      CreateNewCairnSpace(browser_);
      break;
    case kCmdAppToggleSidebar:
      if (toggle_sidebar_cb_) {
        toggle_sidebar_cb_.Run();
      }
      break;
    case kCmdAppImportChrome:
      chrome::ShowImportDialog(browser_);
      break;
    case kCmdAppBookmarks:
      chrome::ShowBookmarkManager(browser_);
      break;
    case kCmdAppHistory:
      chrome::ShowHistory(browser_);
      break;
    case kCmdAppDownloads:
      chrome::ShowDownloads(browser_);
      break;
    case kCmdAppSettings:
      chrome::ShowSettings(browser_);
      break;
    case kCmdAppAbout:
      chrome::ShowSettingsSubPage(browser_, "help");
      break;
    default:
      break;
  }
}

void CairnTrailingToolbarControls::ApplySelectedTheme(
    std::string_view theme_id) {
  if (!browser_) {
    return;
  }
  active_theme_id_ = std::string(theme_id);
  const std::filesystem::path profile_dir = ProfileDirFromBrowser(browser_);
  cairn::SetActiveThemeId(profile_dir, active_theme_id_);
  const cairn::CairnThemePalette& palette =
      cairn::GetThemePalette(theme_id, IsSystemDarkMode());

  if (persist_enabled_ && !profile_dir_.empty()) {
    io_task_runner_->PostTask(
        FROM_HERE,
        base::BindOnce(
            [](std::filesystem::path dir, std::string id) {
              cairn::SaveThemePreference(dir, id, /*is_off_the_record=*/false);
            },
            profile_dir, active_theme_id_));
  }

  if (Profile* profile = browser_->GetProfile()) {
    if (ThemeService* theme_service =
            ThemeServiceFactory::GetForProfile(profile)) {
      if (theme_id == cairn::kSystemThemeId) {
        theme_service->SetBrowserColorScheme(
            ThemeService::BrowserColorScheme::kSystem);
        theme_service->UseSystemTheme();
      } else {
        ApplyCinemaPalette(theme_service, palette);
      }
    }
  }

  RefreshTheme();
  SyncOpenCairnTabsTheme(browser_, palette.id);
  if (on_theme_changed_cb_) {
    on_theme_changed_cb_.Run();
  }
}

BEGIN_METADATA(CairnLeadingToolbarControls)
END_METADATA

BEGIN_METADATA(CairnTrailingToolbarControls)
END_METADATA
