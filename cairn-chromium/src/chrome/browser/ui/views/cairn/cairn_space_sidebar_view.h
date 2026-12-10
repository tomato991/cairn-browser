// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_SPACE_SIDEBAR_VIEW_H_
#define CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_SPACE_SIDEBAR_VIEW_H_

#include <optional>
#include <string>

#include "base/files/file_path.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "base/scoped_observation.h"
#include "chrome/browser/ui/tabs/tab_strip_model_observer.h"
#include "chrome/browser/ui/views/cairn/cairn_spaces_store.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/views/view.h"

class BrowserWindowInterface;
class TabGroupModel;
class TabStripModel;

namespace base {
class SequencedTaskRunner;
}  // namespace base

namespace tab_groups {
class TabGroupId;
}  // namespace tab_groups

namespace views {
class MdTextButton;
class ScrollView;
}  // namespace views

// Sleek left-edge rail binding Spaces 1:1 to Chromium's TabGroupModel.
class CairnSpaceSidebarView : public views::View, public TabStripModelObserver {
  METADATA_HEADER(CairnSpaceSidebarView, views::View)

 public:
  static constexpr int kSidebarWidth = 52;

  explicit CairnSpaceSidebarView(BrowserWindowInterface* browser);
  CairnSpaceSidebarView(const CairnSpaceSidebarView&) = delete;
  CairnSpaceSidebarView& operator=(const CairnSpaceSidebarView&) = delete;
  ~CairnSpaceSidebarView() override;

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

 private:
  void OnStoreLoaded(cairn::CairnSpacesStore loaded_store);
  void SyncFromTabGroupModel(bool persist);
  void ScheduleRebuildSpaceButtons();
  void RunScheduledRebuild();
  void RebuildSpaceButtons();
  std::u16string BuildNextUnusedSpaceTitle(
      const TabGroupModel* group_model,
      const tab_groups::TabGroupId& exclude_group_id) const;
  void ScheduleSave();
  void ApplyThemeColors();

  void OnSpacePressed(tab_groups::TabGroupId group_id);
  void OnNewSpacePressed();
  void OnImportPressed();

  raw_ptr<BrowserWindowInterface> browser_;
  const bool persist_enabled_;
  base::ScopedObservation<TabStripModel, TabStripModelObserver>
      tab_strip_observation_{this};

  base::FilePath store_path_;
  cairn::CairnSpacesStore store_;
  scoped_refptr<base::SequencedTaskRunner> io_task_runner_;
  bool store_loaded_ = false;
  bool dirty_before_load_ = false;
  bool had_live_groups_ = false;
  bool is_syncing_ = false;
  bool rebuild_pending_ = false;

  raw_ptr<views::ScrollView> scroll_view_ = nullptr;
  raw_ptr<views::View> spaces_container_ = nullptr;
  raw_ptr<views::MdTextButton> new_space_button_ = nullptr;
  raw_ptr<views::MdTextButton> import_button_ = nullptr;

  base::WeakPtrFactory<CairnSpaceSidebarView> weak_factory_{this};
};

#endif  // CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_SPACE_SIDEBAR_VIEW_H_
