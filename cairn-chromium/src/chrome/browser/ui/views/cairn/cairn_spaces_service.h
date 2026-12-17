// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#ifndef CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_SPACES_SERVICE_H_
#define CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_SPACES_SERVICE_H_

#include <atomic>
#include <cstdint>
#include <map>
#include <memory>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <vector>
#include "base/callback_list.h"
#include "base/files/file_path.h"
#include "base/functional/callback.h"
#include "base/memory/raw_ptr.h"
#include "base/memory/weak_ptr.h"
#include "base/observer_list.h"
#include "base/scoped_observation.h"
#include "base/sequence_checker.h"
#include "base/time/time.h"
#include "base/timer/timer.h"
#include "chrome/browser/ui/browser_window/public/browser_collection_observer.h"
#include "chrome/browser/ui/browser_window/public/profile_browser_collection.h"
#include "chrome/browser/ui/tabs/tab_strip_model_observer.h"
#include "chrome/browser/ui/views/cairn/cairn_restore_coordinator.h"
#include "chrome/browser/ui/views/cairn/cairn_session_archive_store.h"
#include "chrome/browser/ui/views/cairn/cairn_spaces_store.h"
#include "components/keyed_service/core/keyed_service.h"
#include "components/tab_groups/tab_group_id.h"

class BrowserWindowInterface;
class GURL;
class Profile;
class TabStripModel;
namespace base { class SequencedTaskRunner; }
namespace content { class WebContents; }
namespace cairn {
void EnsureCairnSpacesServiceFactoryBuilt();
class CairnSpacesService final : public KeyedService,
                                 private BrowserCollectionObserver,
                                 private TabStripModelObserver {
 public:
  class Observer : public base::CheckedObserver {
   public:
    virtual void OnCairnSpacesChanged() {}
    virtual void OnCairnArchiveChanged() {}
  };
  static CairnSpacesService* GetForProfile(Profile*);
  ~CairnSpacesService() override;
  void Shutdown() override;
  void AddObserver(Observer*);
  void RemoveObserver(Observer*);
  const CairnSpacesStore& spaces_store() const { return store_; }
  const CairnSessionArchiveStore& archive_store() const { return archive_store_; }
  bool history_purge_failed() const { return purge_failed_; }
  void NotifyPostCrashLaunch();
  void NotifyStartupNoNativeRestore();
  void NotifyExplicitUserSpaceAction();
  // Activate only after removing legacy per-window disk writers and ensuring
  // agent tabs are marked at creation and excluded from native persistence.
  void NotifyAgentMarkerReady();
  static ParsedUrlInput BuildParsedUrlInput(const GURL&);
  std::vector<RawTabInput> CollectSpaceRawTabs(BrowserWindowInterface*,
      std::optional<tab_groups::TabGroupId>) const;
  SnapshotPreview PreviewSpaceSnapshot(BrowserWindowInterface*,
      std::optional<tab_groups::TabGroupId>, bool fallback, bool titles) const;
  // Returns the staging result; disk persistence is asynchronous.
  SaveSnapshotResult SaveManualSpaceSnapshot(BrowserWindowInterface*,
      std::optional<tab_groups::TabGroupId>, std::string_view name, bool fallback, bool titles);
  bool RestoreArchiveSnapshot(BrowserWindowInterface*, std::string_view id,
                              bool open_in_new_space = true);
  bool RestoreUnmatchedSpace(BrowserWindowInterface*, std::string_view id);
  bool SetAutoArchiveEnabled(bool);
  void PurgeForHistoryClear(bool include_manual, base::OnceClosure on_done);

 private:
  friend class CairnSpacesServiceFactory;
  explicit CairnSpacesService(Profile*);
  void OnBrowserCreated(BrowserWindowInterface*) override;
  void OnBrowserClosed(BrowserWindowInterface*) override;
  void OnBrowserActivated(BrowserWindowInterface*) override;
  void OnTabStripModelChanged(TabStripModel*, const TabStripModelChange&,
                              const TabStripSelectionChange&) override;
  void OnTabStripModelDestroyed(TabStripModel*) override;
  void TabGroupedStateChanged(TabStripModel*,
                              std::optional<tab_groups::TabGroupId>,
                              std::optional<tab_groups::TabGroupId>,
                              tabs::TabInterface*,
                              int) override;
  void OnTabGroupChanged(const TabGroupChange&) override;
  void OnTabChangedAt(tabs::TabInterface*, TabChangeType) override;
  void OnTabPinnedStateChanged(tabs::TabInterface*, int) override;
  bool Eligible(BrowserWindowInterface*) const;
  bool CanPersist() const;
  bool IsPurgedPreClearTab(content::WebContents* wc) const;
  void SnapshotOpenTabsAsPurged();
  void ObserveBrowser(BrowserWindowInterface*);
  void OnNativeRestore(Profile*, int);
  void OnRestoreTimeout(uint64_t);
  void OnStoresLoaded(CairnSpacesStore, CairnSessionArchiveStore, StoreLoadOutcome);
  void Reconcile();
  void ScheduleCapture();
  void FlushSpaces(WriteTicket);
  void FlushArchive(WriteTicket);
  void CaptureAuto(WriteTicket);
  void RunPendingPurge();
  void OnPurgeFinished(CairnSessionArchiveStore, bool);
  std::optional<tab_groups::TabGroupId> OpenUrls(
      BrowserWindowInterface*, const std::vector<std::string>&, bool);
  bool ReserveRestore(std::string_view kind, std::string_view id);
  void NotifySpaces();
  void NotifyArchive();

  SEQUENCE_CHECKER(sequence_checker_);
  const raw_ptr<Profile> profile_;
  const base::FilePath profile_path_;
  const scoped_refptr<base::SequencedTaskRunner> io_task_runner_;
  const std::shared_ptr<std::atomic<uint64_t>> io_fence_;
  CairnRestoreCoordinator coordinator_;
  CairnSpacesStore store_;
  CairnSessionArchiveStore archive_store_;
  std::optional<WriteTicket> pending_spaces_ticket_;
  std::vector<std::pair<base::WeakPtr<content::WebContents>, std::string>>
      purged_open_tabs_;
  base::CallbackListSubscription restore_subscription_;
  base::ScopedObservation<ProfileBrowserCollection, BrowserCollectionObserver>
      browser_observation_{this};
  std::set<raw_ptr<TabStripModel, SetExperimental>> observed_models_;
  base::ObserverList<Observer> observers_;
  base::OneShotTimer restore_timeout_, spaces_debounce_, auto_debounce_, auto_max_;
  std::vector<base::OnceClosure> purge_callbacks_;
  std::map<std::string, base::TimeTicks> recent_restores_;
  bool loaded_ = false, shutdown_ = false, marker_ready_ = false;
  bool purge_running_ = false, purge_requested_ = false, purge_manual_ = false,
       purge_failed_ = false, restoring_ = false;
  base::WeakPtrFactory<CairnSpacesService> weak_factory_{this};
};
}  // namespace cairn
#endif  // CHROME_BROWSER_UI_VIEWS_CAIRN_CAIRN_SPACES_SERVICE_H_
