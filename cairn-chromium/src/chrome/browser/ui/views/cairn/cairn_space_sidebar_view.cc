// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/cairn/cairn_space_sidebar_view.h"

#include <algorithm>
#include <filesystem>
#include <memory>
#include <optional>
#include <string>
#include <unordered_set>
#include <utility>
#include <vector>

#include "base/functional/bind.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/task_traits.h"
#include "base/task/thread_pool.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/ui/browser_tabstrip.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/chrome_pages.h"
#include "chrome/browser/ui/color/chrome_color_id.h"
#include "chrome/browser/ui/tabs/tab_group_model.h"
#include "chrome/browser/ui/tabs/tab_group_theme.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/cairn/cairn_theme_palette.h"
#include "chrome/common/webui_url_constants.h"
#include "components/tab_groups/tab_group_color.h"
#include "components/tab_groups/tab_group_id.h"
#include "components/tab_groups/tab_group_visual_data.h"
#include "components/tabs/public/tab_group.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/range/range.h"
#include "ui/native_theme/native_theme.h"
#include "ui/views/background.h"
#include "ui/views/border.h"
#include "ui/views/controls/button/md_text_button.h"
#include "ui/views/controls/scroll_view.h"
#include "ui/views/layout/box_layout.h"
#include "url/gurl.h"

namespace {

cairn::CairnSpacesStore LoadStoreOnBackground(base::FilePath path) {
  cairn::CairnSpacesStore store(std::filesystem::path(path.value()));
  store.LoadWithStatus();
  return store;
}

void SaveStoreOnBackground(cairn::CairnSpacesStore snapshot) {
  snapshot.Save();
}

std::u16string BuildPillBadgeText(const std::u16string& title,
                                  size_t fallback_index) {
  std::u16string badge;
  size_t i = 0;
  int code_points = 0;
  while (i < title.size() && code_points < 2) {
    const char16_t ch = title[i];
    if (ch >= 0xD800 && ch <= 0xDBFF) {
      if (i + 1 < title.size() && title[i + 1] >= 0xDC00 &&
          title[i + 1] <= 0xDFFF) {
        badge.push_back(ch);
        badge.push_back(title[i + 1]);
        i += 2;
        ++code_points;
      } else {
        ++i;
      }
    } else if (ch >= 0xDC00 && ch <= 0xDFFF) {
      ++i;
    } else {
      badge.push_back(ch);
      ++i;
      ++code_points;
    }
  }
  if (!badge.empty()) {
    return badge;
  }
  return u"S" + base::NumberToString16(fallback_index + 1);
}

}  // namespace

CairnSpaceSidebarView::CairnSpaceSidebarView(BrowserWindowInterface* browser)
    : browser_(browser),
      persist_enabled_(browser && browser->GetProfile() &&
                       !browser->GetProfile()->IsOffTheRecord()),
      io_task_runner_(base::ThreadPool::CreateSequencedTaskRunner(
          {base::MayBlock(), base::TaskPriority::BEST_EFFORT,
           base::TaskShutdownBehavior::BLOCK_SHUTDOWN})) {
  SetVisible(false);

  auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kVertical, gfx::Insets::VH(10, 7), 8));
  layout->set_cross_axis_alignment(
      views::BoxLayout::CrossAxisAlignment::kStretch);

  scroll_view_ = AddChildView(std::make_unique<views::ScrollView>());
  scroll_view_->SetHorizontalScrollBarMode(
      views::ScrollView::ScrollBarMode::kDisabled);
  scroll_view_->SetDrawOverflowIndicator(false);
  auto container = std::make_unique<views::View>();
  auto* container_layout =
      container->SetLayoutManager(std::make_unique<views::BoxLayout>(
          views::BoxLayout::Orientation::kVertical, gfx::Insets(), 6));
  container_layout->set_cross_axis_alignment(
      views::BoxLayout::CrossAxisAlignment::kStretch);
  spaces_container_ = scroll_view_->SetContents(std::move(container));
  layout->SetFlexForView(scroll_view_, 1);

  new_space_button_ = AddChildView(std::make_unique<views::MdTextButton>(
      base::BindRepeating(&CairnSpaceSidebarView::OnNewSpacePressed,
                          weak_factory_.GetWeakPtr()),
      u"+"));
  new_space_button_->SetTooltipText(u"New Space");
  new_space_button_->SetAccessibleName(u"New Space");
  new_space_button_->SetCornerRadius(12.0f);
  new_space_button_->SetCustomPadding(gfx::Insets::VH(6, 0));

  import_button_ = AddChildView(std::make_unique<views::MdTextButton>(
      base::BindRepeating(&CairnSpaceSidebarView::OnImportPressed,
                          weak_factory_.GetWeakPtr()),
      u"Imp"));
  import_button_->SetTooltipText(u"Import from Chrome");
  import_button_->SetAccessibleName(u"Import from Chrome");
  import_button_->SetCornerRadius(10.0f);
  import_button_->SetCustomPadding(gfx::Insets::VH(4, 0));

  ApplyThemeColors();

  if (browser_) {
    if (persist_enabled_) {
      if (Profile* profile = browser_->GetProfile()) {
        store_path_ = profile->GetPath().AppendASCII("cairn_spaces.json");
        store_.set_storage_path(std::filesystem::path(store_path_.value()));
        io_task_runner_->PostTaskAndReplyWithResult(
            FROM_HERE, base::BindOnce(&LoadStoreOnBackground, store_path_),
            base::BindOnce(&CairnSpaceSidebarView::OnStoreLoaded,
                           weak_factory_.GetWeakPtr()));
      }
    } else {
      store_loaded_ = true;
    }
    if (TabStripModel* tab_strip_model = browser_->GetTabStripModel()) {
      observed_tab_strip_model_ = tab_strip_model;
      observed_tab_strip_model_->AddObserver(this);
      SyncFromTabGroupModel(/*persist=*/false);
    }
  }
}

CairnSpaceSidebarView::~CairnSpaceSidebarView() {
  if (observed_tab_strip_model_) {
    observed_tab_strip_model_->RemoveObserver(this);
    observed_tab_strip_model_ = nullptr;
  }
}

void CairnSpaceSidebarView::ToggleVisible() {
  expanded_ = !expanded_;
  SetVisible(expanded_);
  PreferredSizeChanged();
  InvalidateLayout();
}

void CairnSpaceSidebarView::RefreshTheme() {
  ApplyThemeColors();
  ScheduleRebuildSpaceButtons();
  SchedulePaint();
}

gfx::Size CairnSpaceSidebarView::CalculatePreferredSize(
    const views::SizeBounds& available_size) const {
  return gfx::Size(expanded_ ? kSidebarWidth : 0, 0);
}

void CairnSpaceSidebarView::OnThemeChanged() {
  views::View::OnThemeChanged();
  ApplyThemeColors();
  ScheduleRebuildSpaceButtons();
}

void CairnSpaceSidebarView::OnTabStripModelChanged(
    TabStripModel* tab_strip_model,
    const TabStripModelChange& change,
    const TabStripSelectionChange& selection) {
  if (is_syncing_) {
    return;
  }
  if (selection.active_tab_changed() ||
      change.type() != TabStripModelChange::kSelectionOnly) {
    SyncFromTabGroupModel(/*persist=*/true);
  }
}

void CairnSpaceSidebarView::TabGroupedStateChanged(
    TabStripModel* tab_strip_model,
    std::optional<tab_groups::TabGroupId> old_group,
    std::optional<tab_groups::TabGroupId> new_group,
    tabs::TabInterface* tab,
    int index) {
  if (is_syncing_) {
    return;
  }
  SyncFromTabGroupModel(/*persist=*/true);
}

void CairnSpaceSidebarView::OnTabGroupChanged(const TabGroupChange& change) {
  if (is_syncing_) {
    return;
  }
  SyncFromTabGroupModel(/*persist=*/true);
}

void CairnSpaceSidebarView::OnTabStripModelDestroyed(
    TabStripModel* tab_strip_model) {
  if (observed_tab_strip_model_ == tab_strip_model) {
    observed_tab_strip_model_->RemoveObserver(this);
    observed_tab_strip_model_ = nullptr;
  }
  browser_ = nullptr;
}

void CairnSpaceSidebarView::OnStoreLoaded(
    cairn::CairnSpacesStore loaded_store) {
  if (!persist_enabled_) {
    return;
  }
  store_ = std::move(loaded_store);
  store_.set_storage_path(std::filesystem::path(store_path_.value()));
  store_loaded_ = true;
  const bool should_persist = dirty_before_load_;
  dirty_before_load_ = false;
  SyncFromTabGroupModel(should_persist);
}

void CairnSpaceSidebarView::SyncFromTabGroupModel(bool persist) {
  if (!browser_) {
    return;
  }
  TabStripModel* tab_strip_model = browser_->GetTabStripModel();
  if (!tab_strip_model || !tab_strip_model->SupportsTabGroups()) {
    return;
  }
  TabGroupModel* group_model = tab_strip_model->group_model();
  if (!group_model) {
    return;
  }

  is_syncing_ = true;
  const int active_index = tab_strip_model->active_index();
  const std::optional<tab_groups::TabGroupId> active_group =
      active_index != TabStripModel::kNoTab
          ? tab_strip_model->GetTabGroupForTab(active_index)
          : std::nullopt;

  std::vector<cairn::LiveTabGroupInfo> live_groups;
  const std::vector<tab_groups::TabGroupId> group_ids =
      group_model->ListTabGroups();
  live_groups.reserve(group_ids.size());

  for (const tab_groups::TabGroupId& group_id : group_ids) {
    if (!group_model->ContainsTabGroup(group_id)) {
      continue;
    }
    const TabGroup* group = group_model->GetTabGroup(group_id);
    const tab_groups::TabGroupVisualData* visuals = group->visual_data();
    cairn::LiveTabGroupInfo info;
    info.tab_group_token = group_id.ToString();
    info.name = visuals ? base::UTF16ToUTF8(visuals->title()) : std::string();
    info.color_id = visuals ? static_cast<int>(visuals->color()) : 0;
    info.is_active = active_group.has_value() && *active_group == group_id;
    if (info.is_active) {
      const gfx::Range tabs = group->ListTabs();
      if (!tabs.is_empty() && active_index >= static_cast<int>(tabs.start())) {
        info.active_relative_index =
            active_index - static_cast<int>(tabs.start());
      }
    }
    live_groups.push_back(std::move(info));
  }

  const bool preserve_on_empty = !had_live_groups_;
  if (!live_groups.empty()) {
    had_live_groups_ = true;
  }
  store_.SyncWithLiveGroups(live_groups, preserve_on_empty);
  is_syncing_ = false;

  // INVARIANT: Defer RemoveAllChildViews() until after synchronous click and
  // observer stacks unwind to avoid use-after-free on pressed pill buttons.
  ScheduleRebuildSpaceButtons();
  if (persist && (!live_groups.empty() || had_live_groups_)) {
    if (!store_loaded_) {
      dirty_before_load_ = true;
    } else {
      ScheduleSave();
    }
  }
}

void CairnSpaceSidebarView::ScheduleRebuildSpaceButtons() {
  if (rebuild_pending_) {
    return;
  }
  rebuild_pending_ = true;
  base::SequencedTaskRunner::GetCurrentDefault()->PostTask(
      FROM_HERE, base::BindOnce(&CairnSpaceSidebarView::RunScheduledRebuild,
                                weak_factory_.GetWeakPtr()));
}

void CairnSpaceSidebarView::RunScheduledRebuild() {
  rebuild_pending_ = false;
  RebuildSpaceButtons();
}

void CairnSpaceSidebarView::RebuildSpaceButtons() {
  if (!spaces_container_ || !browser_) {
    return;
  }
  spaces_container_->RemoveAllChildViews();

  TabStripModel* tab_strip_model = browser_->GetTabStripModel();
  if (!tab_strip_model || !tab_strip_model->SupportsTabGroups() ||
      !tab_strip_model->group_model()) {
    return;
  }

  TabGroupModel* group_model = tab_strip_model->group_model();
  const int active_index = tab_strip_model->active_index();
  const std::optional<tab_groups::TabGroupId> active_group =
      active_index != TabStripModel::kNoTab
          ? tab_strip_model->GetTabGroupForTab(active_index)
          : std::nullopt;

  const std::vector<tab_groups::TabGroupId> group_ids =
      group_model->ListTabGroups();
  for (size_t i = 0; i < group_ids.size(); ++i) {
    const tab_groups::TabGroupId& group_id = group_ids[i];
    if (!group_model->ContainsTabGroup(group_id)) {
      continue;
    }
    const TabGroup* group = group_model->GetTabGroup(group_id);
    const tab_groups::TabGroupVisualData* visuals = group->visual_data();
    const tab_groups::TabGroupColorId color_id =
        visuals ? visuals->color() : tab_groups::TabGroupColorId::kGrey;
    std::u16string title;
    if (visuals && !visuals->title().empty()) {
      title = visuals->title();
    } else if (const cairn::SpaceRecord* record =
                   store_.FindByTabGroupToken(group_id.ToString())) {
      title = base::UTF8ToUTF16(record->name);
    }

    const bool is_active = active_group.has_value() && *active_group == group_id;
    const ui::ColorId group_color =
        GetTabGroupTabStripColorId(color_id, /*active_frame=*/true);

    auto button = std::make_unique<views::MdTextButton>(
        base::BindRepeating(&CairnSpaceSidebarView::OnSpacePressed,
                            weak_factory_.GetWeakPtr(), group_id),
        BuildPillBadgeText(title, i));
    const std::u16string accessible_label =
        title.empty() ? (u"Space " + base::NumberToString16(i + 1)) : title;
    button->SetTooltipText(accessible_label);
    button->SetAccessibleName(accessible_label);
    button->SetCornerRadius(12.0f);
    button->SetCustomPadding(gfx::Insets::VH(8, 0));

    if (is_active) {
      button->SetBgColorOverride(group_color);
      button->SetStrokeColorOverride(kColorToolbarText);
      button->SetEnabledTextColors(kColorToolbarText);
    } else {
      button->SetBgColorOverride(kColorToolbarBackgroundSubtleEmphasis);
      button->SetStrokeColorOverride(group_color);
      button->SetEnabledTextColors(kColorToolbarButtonText);
    }

    spaces_container_->AddChildView(std::move(button));
  }

  spaces_container_->InvalidateLayout();
  InvalidateLayout();
}

std::u16string CairnSpaceSidebarView::BuildNextUnusedSpaceTitle(
    const TabGroupModel* group_model,
    const tab_groups::TabGroupId& exclude_group_id) const {
  std::unordered_set<std::string> used_names;
  const std::string exclude_token = exclude_group_id.ToString();

  if (group_model) {
    for (const tab_groups::TabGroupId& id : group_model->ListTabGroups()) {
      if (id == exclude_group_id || !group_model->ContainsTabGroup(id)) {
        continue;
      }
      if (const auto* visuals = group_model->GetTabGroup(id)->visual_data();
          visuals && !visuals->title().empty()) {
        used_names.insert(base::UTF16ToUTF8(visuals->title()));
      }
    }
  }
  for (const auto& record : store_.spaces()) {
    if (record.tab_group_token != exclude_token && !record.name.empty()) {
      used_names.insert(record.name);
    }
  }

  for (size_t n = 1;; ++n) {
    std::string candidate = "Space " + base::NumberToString(n);
    if (!used_names.contains(candidate)) {
      return base::UTF8ToUTF16(candidate);
    }
  }
}

void CairnSpaceSidebarView::ScheduleSave() {
  if (!persist_enabled_ || store_path_.empty()) {
    return;
  }
  io_task_runner_->PostTask(FROM_HERE,
                            base::BindOnce(&SaveStoreOnBackground, store_));
}

void CairnSpaceSidebarView::ApplyThemeColors() {
  std::filesystem::path profile_dir;
  if (browser_ && browser_->GetProfile()) {
    profile_dir = std::filesystem::path(browser_->GetProfile()->GetPath().value());
  }
  const bool system_dark =
      ui::NativeTheme::GetInstanceForNativeUi()->preferred_color_scheme() ==
      ui::NativeTheme::PreferredColorScheme::kDark;
  const std::string theme_id = cairn::GetActiveThemeId(profile_dir);
  const cairn::CairnThemePalette& palette =
      cairn::GetThemePalette(theme_id, system_dark);

  SetBackground(
      views::CreateSolidBackground(static_cast<SkColor>(palette.surface)));
  SetBorder(views::CreateSolidSidedBorder(
      gfx::Insets::TLBR(0, 0, 0, 1), static_cast<SkColor>(palette.border)));
  if (new_space_button_) {
    new_space_button_->SetBgColorOverride(
        static_cast<SkColor>(palette.pill_bg));
    new_space_button_->SetStrokeColorOverride(
        static_cast<SkColor>(palette.border));
    new_space_button_->SetEnabledTextColors(static_cast<SkColor>(palette.text));
  }
  if (import_button_) {
    import_button_->SetBgColorOverride(static_cast<SkColor>(palette.pill_bg));
    import_button_->SetStrokeColorOverride(
        static_cast<SkColor>(palette.border));
    import_button_->SetEnabledTextColors(static_cast<SkColor>(palette.muted));
  }
}

void CairnSpaceSidebarView::OnSpacePressed(tab_groups::TabGroupId group_id) {
  if (!browser_) {
    return;
  }
  TabStripModel* tab_strip_model = browser_->GetTabStripModel();
  if (!tab_strip_model || !tab_strip_model->SupportsTabGroups()) {
    return;
  }
  TabGroupModel* group_model = tab_strip_model->group_model();
  if (!group_model || !group_model->ContainsTabGroup(group_id)) {
    return;
  }

  TabGroup* group = group_model->GetTabGroup(group_id);
  const gfx::Range tabs = group->ListTabs();
  if (tabs.is_empty()) {
    return;
  }

  if (const auto* visuals = group->visual_data();
      visuals && visuals->is_collapsed()) {
    tab_strip_model->ChangeTabGroupVisuals(
        group_id,
        tab_groups::TabGroupVisualData(visuals->title(), visuals->color(),
                                       /*is_collapsed=*/false));
  }

  size_t relative_index = 0;
  if (const cairn::SpaceRecord* record =
          store_.FindByTabGroupToken(group_id.ToString())) {
    relative_index = std::min<size_t>(
        static_cast<size_t>(std::max(0, record->last_active_index)),
        tabs.length() - 1);
  }

  const int target_index = static_cast<int>(tabs.start() + relative_index);
  tab_strip_model->ActivateTabAt(
      target_index,
      TabStripUserGestureDetails(
          TabStripUserGestureDetails::GestureType::kMouse));
}

void CairnSpaceSidebarView::OnNewSpacePressed() {
  if (!browser_) {
    return;
  }
  TabStripModel* tab_strip_model = browser_->GetTabStripModel();
  if (!tab_strip_model || !tab_strip_model->SupportsTabGroups()) {
    return;
  }

  chrome::AddTabAt(browser_, GURL(chrome::kChromeUINewTabURL), -1, true);
  const int new_index = tab_strip_model->active_index();
  if (new_index == TabStripModel::kNoTab) {
    return;
  }

  const tab_groups::TabGroupId group_id =
      tab_strip_model->AddToNewGroup({new_index});
  TabGroupModel* group_model = tab_strip_model->group_model();
  if (group_model && group_model->ContainsTabGroup(group_id)) {
    const TabGroup* group = group_model->GetTabGroup(group_id);
    if (const auto* visuals = group->visual_data();
        visuals && visuals->title().empty()) {
      const std::u16string title =
          BuildNextUnusedSpaceTitle(group_model, group_id);
      tab_strip_model->ChangeTabGroupVisuals(
          group_id,
          tab_groups::TabGroupVisualData(title, visuals->color(),
                                         /*is_collapsed=*/false));
    }
  }
}

void CairnSpaceSidebarView::OnImportPressed() {
  if (!browser_) {
    return;
  }
  chrome::ShowImportDialog(browser_);
}

BEGIN_METADATA(CairnSpaceSidebarView)
END_METADATA
