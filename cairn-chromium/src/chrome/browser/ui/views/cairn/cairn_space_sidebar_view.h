// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_SPACE_SIDEBAR_VIEW_H_
#define CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_SPACE_SIDEBAR_VIEW_H_

#include <optional>
#include <string>

#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "chrome/browser/ui/tabs/tab_strip_model_observer.h"
#include "chrome/browser/ui/views/cairn/cairn_spaces_service.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/views/view.h"

class BrowserWindowInterface;
class TabGroupModel;
class TabStripModel;

namespace tab_groups {
class TabGroupId;
}  // namespace tab_groups

namespace views {
class MdTextButton;
class ScrollView;
}  // namespace views

// Sleek left-edge rail rendering live TabGroups and unmatched saved Spaces
// backed by the profile-scoped CairnSpacesService (zero direct disk writes).
class CairnSpaceSidebarView : public views::View,
                              public TabStripModelObserver,
                              public cairn::CairnSpacesService::Observer {
  METADATA_HEADER(CairnSpaceSidebarView, views::View)

 public:
  static constexpr int kSidebarWidth = 56;

  explicit CairnSpaceSidebarView(BrowserWindowInterface* browser);
  CairnSpaceSidebarView(const CairnSpaceSidebarView&) = delete;
  CairnSpaceSidebarView& operator=(const CairnSpaceSidebarView&) = delete;
  ~CairnSpaceSidebarView() override;

  void ToggleVisible();
  void RefreshTheme();

  // views::View:
  gfx::Size CalculatePreferredSize(
      const views::SizeBounds& available_size) const override;
  void OnThemeChanged() override;

  // TabStripModelObserver:
  void OnTabStripModelChanged(
      TabStripModel* tab_strip_model,
      const TabStripModelChange& change,
      const TabStripSelectionChange& selection) override;
  void TabGroupedStateChanged(
      TabStripModel* tab_strip_model,
      std::optional<tab_groups::TabGroupId> old_group,
      std::optional<tab_groups::TabGroupId> new_group,
      tabs::TabInterface* tab,
      int index) override;
  void OnTabGroupChanged(const TabGroupChange& change) override;
  void OnTabStripModelDestroyed(TabStripModel* tab_strip_model) override;

  // cairn::CairnSpacesService::Observer:
  void OnCairnSpacesChanged() override;

 private:
  void ScheduleRebuildSpaceButtons();
  void RunScheduledRebuild();
  void RebuildSpaceButtons();
  std::u16string BuildNextUnusedSpaceTitle(
      const TabGroupModel* group_model,
      const tab_groups::TabGroupId& exclude_group_id) const;
  void ApplyThemeColors();

  void OnSpacePressed(tab_groups::TabGroupId group_id);
  void OnSavedSpacePressed(std::string space_id);
  void OnNewSpacePressed();
  void OnImportPressed();

  raw_ptr<BrowserWindowInterface> browser_;
  raw_ptr<TabStripModel> observed_tab_strip_model_ = nullptr;
  raw_ptr<cairn::CairnSpacesService> spaces_service_ = nullptr;
  base::ScopedObservation<cairn::CairnSpacesService,
                          cairn::CairnSpacesService::Observer>
      service_observation_{this};

  bool rebuild_pending_ = false;
  bool expanded_ = false;

  raw_ptr<views::ScrollView> scroll_view_ = nullptr;
  raw_ptr<views::View> spaces_container_ = nullptr;
  raw_ptr<views::MdTextButton> new_space_button_ = nullptr;
  raw_ptr<views::MdTextButton> import_button_ = nullptr;

  base::WeakPtrFactory<CairnSpaceSidebarView> weak_factory_{this};
};

#endif  // CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_SPACE_SIDEBAR_VIEW_H_
