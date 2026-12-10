// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/cairn/cairn_space_sidebar_view.h"

#include <algorithm>
#include <filesystem>
#include <memory>
#include <optional>
#include <string>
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
#include "chrome/common/webui_url_constants.h"
#include "components/tab_groups/tab_group_color.h"
#include "components/tab_groups/tab_group_id.h"
#include "components/tab_groups/tab_group_visual_data.h"
#include "components/tabs/public/tab_group.h"
#include "ui/base/metadata/metadata_impl_macros.h"
#include "ui/gfx/geometry/insets.h"
#include "ui/gfx/geometry/size.h"
#include "ui/gfx/range/range.h"
#include "ui/views/background.h"
#include "ui/views/border.h"
#include "ui/views/controls/button/md_text_button.h"
#include "ui/views/controls/scroll_view.h"
#include "ui/views/layout/box_layout.h"
#include "url/gurl.h"

namespace {

cairn::CairnSpacesStore LoadStoreOnBackground(base::FilePath path) {
  cairn::CairnSpacesStore store(std::filesystem::path(path.AsUTF8Unsafe()));
  store.LoadWithStatus();
  return store;
}

void SaveStoreOnBackground(cairn::CairnSpacesStore snapshot) {
  snapshot.Save();
}

std::u16string BuildPillBadgeText(const std::u16string& title,
                                  size_t fallback_index) {
  if (!title.empty()) {
    return title.substr(0, std::min<size_t>(2, title.size()));
  }
  return u"S" + base::NumberToString16(fallback_index + 1);
}

}  // namespace

CairnSpaceSidebarView::CairnSpaceSidebarView(BrowserWindowInterface* browser)
    : browser_(browser),
      io_task_runner_(base::ThreadPool::CreateSequencedTaskRunner(
          {base::MayBlock(), base::TaskPriority::BEST_EFFORT,
           base::TaskShutdownBehavior::BLOCK_SHUTDOWN})) {
  auto* layout = SetLayoutManager(std::make_unique<views::BoxLayout>(
      views::BoxLayout::Orientation::kVertical, gfx::Insets::VH(8, 6), 6));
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
                          base::Unretained(this)),
      u"+"));
  new_space_button_->SetTooltipText(u"New Space");
  new_space_button_->SetAccessibleName(u"New Space");
  new_space_button_->SetCornerRadius(12.0f);
  new_space_button_->SetCustomPadding(gfx::Insets::VH(6, 0));

  import_button_ = AddChildView(std::make_unique<views::MdTextButton>(
      base::BindRepeating(&CairnSpaceSidebarView::OnImportPressed,
                          base::Unretained(this)),
      u"Imp"));
  import_button_->SetTooltipText(u"Import from Chrome");
  import_button_->SetAccessibleName(u"Import from Chrome");
  import_button_->SetCornerRadius(10.0f);
  import_button_->SetCustomPadding(gfx::Insets::VH(4, 0));

  ApplyThemeColors();

  if (browser_) {
    if (Profile* profile = browser_->GetProfile()) {
      store_path_ = profile->GetPath().AppendASCII("cairn_spaces.json");
      store_.set_storage_path(std::filesystem::path(store_path_.AsUTF8Unsafe()));
      io_task_runner_->PostTaskAndReplyWithResult(
          FROM_HERE, base::BindOnce(&LoadStoreOnBackground, store_path_),
          base::BindOnce(&CairnSpaceSidebarView::OnStoreLoaded,
                         weak_factory_.GetWeakPtr()));
    }
    if (TabStripModel* tab_strip_model = browser_->GetTabStripModel()) {
      tab_strip_observation_.Observe(tab_strip_model);
      SyncFromTabGroupModel(/*persist=*/false);
    }
  }
}

CairnSpaceSidebarView::~CairnSpaceSidebarView() = default;

gfx::Size CairnSpaceSidebarView::CalculatePreferredSize(
    const views::SizeBounds& available_size) const {
  return gfx::Size(kSidebarWidth, 0);
}

void CairnSpaceSidebarView::OnThemeChanged() {
  views::View::OnThemeChanged();
  ApplyThemeColors();
  RebuildSpaceButtons();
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

void CairnSpaceSidebarView::OnTabGroupChanged(const TabGroupChange& change) {
  if (is_syncing_) {
    return;
  }
  SyncFromTabGroupModel(/*persist=*/true);
}

void CairnSpaceSidebarView::OnStoreLoaded(
    cairn::CairnSpacesStore loaded_store) {
  store_ = std::move(loaded_store);
  store_.set_storage_path(std::filesystem::path(store_path_.AsUTF8Unsafe()));
  store_loaded_ = true;
  SyncFromTabGroupModel(/*persist=*/false);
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

  store_.SyncWithLiveGroups(live_groups);
  is_syncing_ = false;

  RebuildSpaceButtons();
  if (persist && store_loaded_) {
    ScheduleSave();
  }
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
    const std::u16string title =
        visuals && !visuals->title().empty()
            ? visuals->title()
            : base::UTF8ToUTF16(
                  store_.FindByTabGroupToken(group_id.ToString())
                      ? store_.FindByTabGroupToken(group_id.ToString())->name
                      : std::string());

    const bool is_active = active_group.has_value() && *active_group == group_id;
    const ui::ColorId group_color =
        GetTabGroupTabStripColorId(color_id, /*active_frame=*/true);

    auto button = std::make_unique<views::MdTextButton>(
        base::BindRepeating(&CairnSpaceSidebarView::OnSpacePressed,
                            base::Unretained(this), group_id),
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

void CairnSpaceSidebarView::ScheduleSave() {
  if (store_path_.empty()) {
    return;
  }
  io_task_runner_->PostTask(FROM_HERE,
                            base::BindOnce(&SaveStoreOnBackground, store_));
}

void CairnSpaceSidebarView::ApplyThemeColors() {
  SetBackground(views::CreateSolidBackground(kColorToolbar));
  SetBorder(views::CreateSolidSidedBorder(
      gfx::Insets::TLBR(0, 0, 0, 1), kColorToolbarContentAreaSeparator));
  if (new_space_button_) {
    new_space_button_->SetBgColorOverride(
        kColorToolbarBackgroundSubtleEmphasis);
    new_space_button_->SetEnabledTextColors(kColorToolbarButtonText);
  }
  if (import_button_) {
    import_button_->SetBgColorOverride(kColorToolbarBackgroundSubtleEmphasis);
    import_button_->SetEnabledTextColors(kColorToolbarButtonText);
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
      const size_t space_number = group_model->ListTabGroups().size();
      tab_strip_model->ChangeTabGroupVisuals(
          group_id,
          tab_groups::TabGroupVisualData(
              u"Space " + base::NumberToString16(space_number),
              visuals->color(), /*is_collapsed=*/false));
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
