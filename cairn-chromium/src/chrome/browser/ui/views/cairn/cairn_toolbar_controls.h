// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_TOOLBAR_CONTROLS_H_
#define CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_TOOLBAR_CONTROLS_H_

#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "base/files/file_path.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/scoped_refptr.h"
#include "base/memory/weak_ptr.h"
#include "build/build_config.h"
#include "chrome/browser/ui/tabs/tab_strip_model_observer.h"
#include "chrome/browser/ui/views/cairn/cairn_theme_palette.h"
#include "components/tab_groups/tab_group_id.h"
#include "ui/base/metadata/metadata_header_macros.h"
#include "ui/menus/simple_menu_model.h"
#include "ui/views/view.h"

class BrowserWindowInterface;
class GURL;
class Profile;
class TabStripModel;

namespace base {
class SequencedTaskRunner;
}  // namespace base

namespace views {
class MenuRunner;
}  // namespace views

namespace cairn {
#if BUILDFLAG(IS_MAC)
// Empty when this profile should use Chromium's normal new-tab fallback.
GURL ResolveStartupHomeUrlForProfile(Profile* profile);
void ApplyStartupThemeIfUnset(Profile* profile);
#endif

class CairnIconButton;
class CairnHandOffPillButton;
class CairnSpacePillButton;
class CairnThemeOrbButton;
}  // namespace cairn

// Leading toolbar controls: Cairn Waystone emblem (Home) + Active Space pill.
// Does NOT include browser_view.h to avoid GN circular dependencies.
class CairnLeadingToolbarControls : public views::View,
                                    public TabStripModelObserver,
                                    public ui::SimpleMenuModel::Delegate {
  METADATA_HEADER(CairnLeadingToolbarControls, views::View)

 public:
  CairnLeadingToolbarControls(BrowserWindowInterface* browser,
                              base::RepeatingClosure toggle_sidebar_cb);
  CairnLeadingToolbarControls(const CairnLeadingToolbarControls&) = delete;
  CairnLeadingToolbarControls& operator=(const CairnLeadingToolbarControls&) =
      delete;
  ~CairnLeadingToolbarControls() override;

  void RefreshTheme();

  // views::View:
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

  // ui::SimpleMenuModel::Delegate:
  bool IsCommandIdChecked(int command_id) const override;
  void ExecuteCommand(int command_id, int event_flags) override;

 private:
  void UpdateActiveSpaceState();
  void OnWaystonePressed();
  void OnSpacePillPressed();

  raw_ptr<BrowserWindowInterface> browser_;
  base::RepeatingClosure toggle_sidebar_cb_;
  raw_ptr<TabStripModel> observed_tab_strip_model_ = nullptr;

  std::string active_theme_id_;
  std::optional<tab_groups::TabGroupId> active_group_id_;
  std::vector<tab_groups::TabGroupId> menu_group_ids_;
  std::vector<std::string> menu_snapshot_ids_;

  raw_ptr<cairn::CairnIconButton> waystone_button_ = nullptr;
  raw_ptr<cairn::CairnSpacePillButton> space_pill_button_ = nullptr;

  std::unique_ptr<ui::SimpleMenuModel> archive_submenu_model_;
  std::unique_ptr<ui::SimpleMenuModel> space_menu_model_;
  std::unique_ptr<views::MenuRunner> space_menu_runner_;
};

// Trailing toolbar controls: HandOff pill, Sidebar toggle, 3D Studio shortcut,
// Cinema Theme Orb, and Cairn App Menu.
class CairnTrailingToolbarControls : public views::View,
                                     public ui::SimpleMenuModel::Delegate {
  METADATA_HEADER(CairnTrailingToolbarControls, views::View)

 public:
  CairnTrailingToolbarControls(BrowserWindowInterface* browser,
                               base::RepeatingClosure toggle_sidebar_cb,
                               base::RepeatingClosure on_theme_changed_cb);
  CairnTrailingToolbarControls(const CairnTrailingToolbarControls&) = delete;
  CairnTrailingToolbarControls& operator=(const CairnTrailingToolbarControls&) =
      delete;
  ~CairnTrailingToolbarControls() override;

  void RefreshTheme();

  // views::View:
  void OnThemeChanged() override;

  // ui::SimpleMenuModel::Delegate:
  bool IsCommandIdChecked(int command_id) const override;
  void ExecuteCommand(int command_id, int event_flags) override;

 private:
  void OnHandOffLoaded(bool active);
  void OnHandOffPressed();
  void OnSidebarTogglePressed();
  void OnStudioQuickPressed();
  void OnExtensionsPressed();
  void OnThemeOrbPressed();
  void OnAppMenuPressed();
  void ApplySelectedTheme(std::string_view theme_id);

  raw_ptr<BrowserWindowInterface> browser_;
  base::RepeatingClosure toggle_sidebar_cb_;
  base::RepeatingClosure on_theme_changed_cb_;
  const bool persist_enabled_;
  base::FilePath profile_dir_;
  scoped_refptr<base::SequencedTaskRunner> io_task_runner_;

  std::string active_theme_id_;
  bool handoff_active_ = false;
  std::vector<std::string> app_snapshot_ids_;

  raw_ptr<cairn::CairnHandOffPillButton> handoff_button_ = nullptr;
  raw_ptr<cairn::CairnIconButton> sidebar_button_ = nullptr;
  raw_ptr<cairn::CairnIconButton> studio_button_ = nullptr;
  raw_ptr<cairn::CairnIconButton> extensions_button_ = nullptr;
  raw_ptr<cairn::CairnThemeOrbButton> theme_orb_button_ = nullptr;
  raw_ptr<cairn::CairnIconButton> app_menu_button_ = nullptr;

  std::unique_ptr<ui::SimpleMenuModel> archive_submenu_model_;
  std::unique_ptr<ui::SimpleMenuModel> theme_submenu_model_;
  std::unique_ptr<ui::SimpleMenuModel> menu_model_;
  std::unique_ptr<views::MenuRunner> menu_runner_;

  base::WeakPtrFactory<CairnTrailingToolbarControls> weak_factory_{this};
};

#endif  // CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_TOOLBAR_CONTROLS_H_
