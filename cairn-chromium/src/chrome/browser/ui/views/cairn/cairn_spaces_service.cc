// Copyright 2026 The Cairn Authors
// Use of this source code is governed by a BSD-style license that can be
// found in the LICENSE file.

#include "chrome/browser/ui/views/cairn/cairn_spaces_service.h"

#include <algorithm>
#include <filesystem>
#include <utility>
#include "base/auto_reset.h"
#include "base/functional/bind.h"
#include "base/no_destructor.h"
#include "base/strings/string_number_conversions.h"
#include "base/strings/utf_string_conversions.h"
#include "base/task/sequenced_task_runner.h"
#include "base/task/thread_pool.h"
#include "chrome/browser/cairn/cairn_agent_tab_marker.h"
#include "chrome/browser/lifetime/browser_shutdown.h"
#include "chrome/browser/profiles/profile.h"
#include "chrome/browser/profiles/profile_keyed_service_factory.h"
#include "chrome/browser/sessions/session_restore.h"
#include "chrome/browser/tab_group_sync/tab_group_sync_service_factory.h"
#include "chrome/browser/ui/browser_tabstrip.h"
#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
#include "chrome/browser/ui/tabs/tab_group_model.h"
#include "chrome/browser/ui/tabs/tab_strip_model.h"
#include "chrome/browser/ui/views/cairn/cairn_atomic_file.h"
#include "components/saved_tab_groups/public/tab_group_sync_service.h"
#include "components/tab_groups/tab_group_color.h"
#include "components/tab_groups/tab_group_visual_data.h"
#include "components/tabs/public/tab_group.h"
#include "content/public/browser/render_frame_host.h"
#include "content/public/browser/web_contents.h"
#include "url/gurl.h"

namespace cairn {
namespace {
using FilePath = std::filesystem::path;
using A = AtomicReadStatus;
using S = CairnSpacesStore::LoadStatus;
using H = CairnSessionArchiveStore::LoadStatus;
using O = StoreLoadOutcome;

struct LoadResult {
  CairnSpacesStore spaces;
  CairnSessionArchiveStore archive;
  StoreLoadOutcome outcome;
};
struct PurgeResult { CairnSessionArchiveStore archive; bool ok; };

FilePath SpacesPath(const base::FilePath& profile) {
  return FilePath(profile.value()) / "cairn_spaces.json";
}
FilePath ArchivePath(const base::FilePath& profile) {
  return FilePath(profile.value()) / "cairn_sessions.json";
}
FilePath JointPurgePath(const base::FilePath& profile) {
  return FilePath(profile.value()) / "cairn_history_purge";
}

// Before recovery both startup and live purges fence the two stores with the
// same durable intent. The receipt is only cleared after both members finish.
bool RecoverSpacePurge(const FilePath& path, CairnSpacesStore& spaces,
                       std::optional<uint64_t> pending) {
  if (!spaces.PurgeAllBackupTabs(
          pending == kInvalidDeletionEpoch ? std::nullopt : pending) ||
      spaces.deletion_epoch() == kInvalidDeletionEpoch) {
    return false;
  }
  if (pending == kInvalidDeletionEpoch) {
    if (!WriteFileAtomically(PendingDeletePathFor(path),
                             std::to_string(spaces.deletion_epoch()),
                             {.create_backup = false})) {
      return false;  // Unsafe markers are never removed or followed.
    }
  } else if (!pending && !BeginDeletionEpoch(path, spaces.deletion_epoch())) {
    return false;
  }
  return FinishDeletionEpoch(path, spaces.SerializeToJson());
}

LoadResult LoadStoresOnIo(base::FilePath profile) {
  const auto path = SpacesPath(profile);
  const auto archive_path = ArchivePath(profile);
  const auto joint_path = JointPurgePath(profile);
  auto blocked = [&] {
    // The coordinator's permanent write fence is also appropriate when a
    // deletion cannot be completed. Do not publish either set of old tabs.
    return LoadResult{CairnSpacesStore(path), CairnSessionArchiveStore(archive_path),
                      O::kUnsupportedFutureVersion};
  };
  const auto joint = ReadPendingDeletionEpoch(joint_path);
  if (joint && *joint != 1 && *joint != 2) return blocked();
  const auto pending = ReadPendingDeletionEpoch(path);
  const auto main = ReadSecureFile(path);
  CairnSpacesStore spaces(path);
  CairnSessionArchiveStore archive(archive_path);
  auto outcome = O::kNotFound;
  if (main.status == A::kOk) {
    const auto status = spaces.DeserializeFromJsonWithStatus(main.content);
    if (status == S::kUnsupportedVersion) return blocked();
    outcome = status == S::kOk ? O::kOk : O::kCorruptFresh;
  } else if (main.status != A::kNotFound) {
    return blocked();  // An unsafe/oversized primary may be a newer schema.
  }
  if (pending || joint) {
    if (!RecoverSpacePurge(path, spaces, pending)) return blocked();
    outcome = O::kOk;
  } else if (outcome == O::kCorruptFresh) {
    const auto backup = ReadSecureFile(BackupPathFor(path));
    if (backup.status == A::kOk &&
        spaces.DeserializeFromJsonWithStatus(backup.content) == S::kOk) {
      outcome = O::kCorruptRecoveredFromBackup;
    } else if (spaces.is_read_only()) {
      return blocked();
    }
  }

  // A joint recovery must not resurrect an archive backup even when no
  // archive-member marker was reached before the interrupted shutdown.
  if (joint && !ReadPendingDeletionEpoch(archive_path) &&
      !BeginDeletionEpoch(archive_path, 0)) return blocked();
  const auto archive_status = archive.LoadWithStatus();
  if (archive_status == H::kUnsupportedVersion ||
      (archive_status != H::kOk && archive_status != H::kNotFound &&
       archive.is_read_only())) {
    return blocked();
  }
  if (joint &&
      ((archive_status != H::kOk && archive_status != H::kNotFound) ||
       !archive.PurgeForHistoryClear(*joint == 2) ||
       !FinishDeletionEpoch(joint_path, ""))) return blocked();
  return {std::move(spaces), std::move(archive), outcome};
}

bool WriteSpacesOnIo(base::FilePath profile, std::string payload,
                     std::shared_ptr<std::atomic<uint64_t>> fence,
                     uint64_t generation) {
  if (fence->load(std::memory_order_acquire) != generation ||
      ReadPendingDeletionEpoch(JointPurgePath(profile))) return false;
  const auto path = SpacesPath(profile);
  const auto primary = ReadSecureFile(path);
  bool backup = true;
  if (primary.status == A::kOk) {
    CairnSpacesStore before(path);
    const auto status = before.DeserializeFromJsonWithStatus(primary.content);
    if (status == S::kUnsupportedVersion) return false;
    backup = status == S::kOk;  // Do not replace the last good copy with corruption.
  } else if (primary.status != A::kNotFound) {
    return false;
  }
  return fence->load(std::memory_order_acquire) == generation &&
      WriteFileAtomically(path, payload, {.create_backup = backup});
}

bool SaveArchiveOnIo(base::FilePath profile,
                     CairnSessionArchiveStore archive,
                     std::shared_ptr<std::atomic<uint64_t>> fence,
                     uint64_t generation) {
  if (fence->load(std::memory_order_acquire) != generation ||
      ReadPendingDeletionEpoch(JointPurgePath(profile))) {
    return false;
  }
  return archive.Save();
}

void MarkJointPurgeOnIo(base::FilePath profile, bool include_manual) {
  BeginDeletionEpoch(JointPurgePath(profile), include_manual ? 2 : 1);
}

PurgeResult PurgeOnIo(base::FilePath profile, std::string payload,
                      uint64_t epoch, CairnSessionArchiveStore archive,
                      bool include_manual) {
  const auto path = SpacesPath(profile);
  const auto joint = JointPurgePath(profile);
  if (!BeginDeletionEpoch(joint, include_manual ? 2 : 1)) {
    return {std::move(archive), false};
  }
  bool spaces_ok = false;
  const auto primary = ReadSecureFile(path);
  CairnSpacesStore before(path);
  if (epoch != kInvalidDeletionEpoch &&
      (primary.status == A::kNotFound ||
       (primary.status == A::kOk &&
        before.DeserializeFromJsonWithStatus(primary.content) != S::kUnsupportedVersion)) &&
      BeginDeletionEpoch(path, epoch) &&
      FinishDeletionEpoch(path, payload)) {
    spaces_ok = true;
  }
  const bool archive_ok = archive.PurgeForHistoryClear(include_manual);
  const bool joint_ok = spaces_ok && archive_ok && FinishDeletionEpoch(joint, "");
  return {std::move(archive), joint_ok};
}

bool Regular(Profile* p) { return p && p->IsRegularProfile() && !p->IsOffTheRecord(); }
bool UserContents(content::WebContents* wc) {
  if (!wc) return false;
  if (auto* opener = wc->GetOpener())
    CairnAgentTabMarker::PropagateIfOpenerMarked(
        wc, content::WebContents::FromRenderFrameHost(opener));
  return !CairnAgentTabMarker::IsAgentOrOffTheRecord(wc) &&
         wc->GetPrimaryMainFrame() && !wc->GetPrimaryMainFrame()->IsErrorDocument();
}
}  // namespace

class CairnSpacesServiceFactory final : public ProfileKeyedServiceFactory {
 public:
  static CairnSpacesServiceFactory* GetInstance() {
    static base::NoDestructor<CairnSpacesServiceFactory> instance;
    return instance.get();
  }
  CairnSpacesService* Get(Profile* p) {
    return static_cast<CairnSpacesService*>(GetServiceForBrowserContext(p, true));
  }
 private:
  friend class base::NoDestructor<CairnSpacesServiceFactory>;
  CairnSpacesServiceFactory()
      : ProfileKeyedServiceFactory("CairnSpacesService",
            ProfileSelections::Builder().WithRegular(ProfileSelection::kOriginalOnly)
                .WithGuest(ProfileSelection::kNone).WithSystem(ProfileSelection::kNone)
                .WithAshInternals(ProfileSelection::kNone).Build()) {
    DependsOn(tab_groups::TabGroupSyncServiceFactory::GetInstance());
  }
  bool ServiceIsCreatedWithBrowserContext() const override { return true; }
  std::unique_ptr<KeyedService> BuildServiceInstanceForBrowserContext(
      content::BrowserContext* context) const override {
    auto* p = context ? Profile::FromBrowserContext(context) : nullptr;
    if (!Regular(p)) return nullptr;
    return std::unique_ptr<CairnSpacesService>(new CairnSpacesService(p));
  }
};
void EnsureCairnSpacesServiceFactoryBuilt() {
  CairnSpacesServiceFactory::GetInstance();
}
CairnSpacesService* CairnSpacesService::GetForProfile(Profile* p) {
  return Regular(p) ? CairnSpacesServiceFactory::GetInstance()->Get(p) : nullptr;
}
CairnSpacesService::CairnSpacesService(Profile* p)
    : profile_(p), profile_path_(p->GetPath()),
      io_task_runner_(base::ThreadPool::CreateSequencedTaskRunner(
          {base::MayBlock(), base::TaskPriority::BEST_EFFORT,
           base::TaskShutdownBehavior::BLOCK_SHUTDOWN})),
      io_fence_(std::make_shared<std::atomic<uint64_t>>(0)) {
  restore_subscription_ = SessionRestore::RegisterOnSessionRestoredCallback(
      base::BindRepeating(&CairnSpacesService::OnNativeRestore, weak_factory_.GetWeakPtr()));
  if (auto* collection = ProfileBrowserCollection::GetForProfile(p)) {
    browser_observation_.Observe(collection);
    collection->ForEach([this](BrowserWindowInterface* b) { ObserveBrowser(b); return true; });
  }
  io_task_runner_->PostTaskAndReplyWithResult(FROM_HERE,
      base::BindOnce(&LoadStoresOnIo, profile_path_),
      base::BindOnce([](base::WeakPtr<CairnSpacesService> self, LoadResult r) {
        if (self) self->OnStoresLoaded(std::move(r.spaces), std::move(r.archive), r.outcome);
      }, weak_factory_.GetWeakPtr()));
  restore_timeout_.Start(FROM_HERE, base::Seconds(15),
      base::BindOnce(&CairnSpacesService::OnRestoreTimeout, weak_factory_.GetWeakPtr(),
                     coordinator_.startup_generation()));
}
CairnSpacesService::~CairnSpacesService() {
  Shutdown();
}
void CairnSpacesService::AddObserver(Observer* o) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  observers_.AddObserver(o);
}
void CairnSpacesService::RemoveObserver(Observer* o) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  observers_.RemoveObserver(o);
}
void CairnSpacesService::NotifySpaces() {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  for (auto& o : observers_) o.OnCairnSpacesChanged();
}
void CairnSpacesService::NotifyArchive() {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  for (auto& o : observers_) o.OnCairnArchiveChanged();
}
bool CairnSpacesService::Eligible(BrowserWindowInterface* b) const {
  return b && b->GetProfile() == profile_ && b->GetType() == BrowserWindowInterface::TYPE_NORMAL &&
         b->GetTabStripModel();
}
bool CairnSpacesService::CanPersist() const {
  return !shutdown_ && loaded_ && marker_ready_ && !purge_running_ && !purge_requested_ &&
         !purge_failed_ && coordinator_.can_persist();
}
bool CairnSpacesService::IsPurgedPreClearTab(content::WebContents* wc) const {
  if (!wc || purged_open_tabs_.empty()) return false;
  const std::string spec = wc->GetLastCommittedURL().spec();
  for (const auto& entry : purged_open_tabs_) {
    if (entry.first && entry.first.get() == wc && entry.second == spec) {
      return true;
    }
  }
  return false;
}
void CairnSpacesService::SnapshotOpenTabsAsPurged() {
  purged_open_tabs_.clear();
  if (!browser_observation_.IsObserving()) return;
  browser_observation_.GetSource()->ForEach([&](BrowserWindowInterface* b) {
    if (!Eligible(b)) return true;
    auto* m = b->GetTabStripModel();
    for (int i = 0; i < m->count(); ++i) {
      if (auto* wc = m->GetWebContentsAt(i)) {
        purged_open_tabs_.emplace_back(wc->GetWeakPtr(),
                                       wc->GetLastCommittedURL().spec());
      }
    }
    return true;
  });
}
void CairnSpacesService::ObserveBrowser(BrowserWindowInterface* b) {
  if (Eligible(b) && observed_models_.insert(b->GetTabStripModel()).second)
    b->GetTabStripModel()->AddObserver(this);
}
void CairnSpacesService::OnBrowserCreated(BrowserWindowInterface* b) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  ObserveBrowser(b);
  if (coordinator_.phase() == RestorePhase::kReconcile) Reconcile();
  ScheduleCapture();
}
void CairnSpacesService::OnBrowserClosed(BrowserWindowInterface* b) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (auto* m = b ? b->GetTabStripModel() : nullptr; m && observed_models_.erase(m)) m->RemoveObserver(this);
  if (browser_shutdown::IsTryingToQuit() || browser_shutdown::HasShutdownStarted() ||
      observed_models_.empty()) {
    return;
  }
  ScheduleCapture();
}
void CairnSpacesService::OnBrowserActivated(BrowserWindowInterface*) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  ScheduleCapture();
}
void CairnSpacesService::OnTabStripModelDestroyed(TabStripModel* m) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  observed_models_.erase(m);
  if (browser_shutdown::IsTryingToQuit() || browser_shutdown::HasShutdownStarted() ||
      observed_models_.empty()) {
    return;
  }
  ScheduleCapture();
}
void CairnSpacesService::OnTabStripModelChanged(TabStripModel*, const TabStripModelChange& change,
    const TabStripSelectionChange&) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (change.type() == TabStripModelChange::kInserted) {
    for (const auto& item : change.GetInsert()->contents) {
      if (content::WebContents* wc = item.contents.get();
          wc && wc->GetOpener()) {
        CairnAgentTabMarker::PropagateIfOpenerMarked(
            wc, content::WebContents::FromRenderFrameHost(wc->GetOpener()));
      }
    }
  }
  if (coordinator_.phase() == RestorePhase::kReconcile) Reconcile();
  ScheduleCapture();
}
void CairnSpacesService::TabGroupedStateChanged(
    TabStripModel*,
    std::optional<tab_groups::TabGroupId>,
    std::optional<tab_groups::TabGroupId>,
    tabs::TabInterface*,
    int) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (coordinator_.phase() == RestorePhase::kReconcile) Reconcile();
  ScheduleCapture();
}
void CairnSpacesService::OnTabGroupChanged(const TabGroupChange&) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (coordinator_.phase() == RestorePhase::kReconcile) Reconcile();
  ScheduleCapture();
}
void CairnSpacesService::OnTabChangedAt(tabs::TabInterface*, TabChangeType) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  ScheduleCapture();
}
void CairnSpacesService::OnTabPinnedStateChanged(tabs::TabInterface*, int) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  ScheduleCapture();
}
void CairnSpacesService::OnNativeRestore(Profile* p, int count) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (p != profile_ || shutdown_) return;
  coordinator_.OnNativeRestoreCompleted(coordinator_.startup_generation(), count);
  restore_timeout_.Stop(); Reconcile();
}
void CairnSpacesService::NotifyStartupNoNativeRestore() {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (shutdown_) return;
  coordinator_.OnStartupNoRestore(coordinator_.startup_generation());
  restore_timeout_.Stop(); Reconcile();
}
void CairnSpacesService::NotifyPostCrashLaunch() {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (shutdown_) return;
  coordinator_.OnPostCrashLaunch(coordinator_.startup_generation());
  restore_timeout_.Stop();
  io_fence_->fetch_add(1);
  spaces_debounce_.Stop();
  pending_spaces_ticket_.reset();
  auto_debounce_.Stop();
  auto_max_.Stop();
  NotifySpaces();
}
void CairnSpacesService::NotifyExplicitUserSpaceAction() {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (shutdown_) return;
  coordinator_.OnExplicitUserSpaceAction(); Reconcile();
}
void CairnSpacesService::NotifyAgentMarkerReady() {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (shutdown_) return;
  marker_ready_ = true; Reconcile();
}
void CairnSpacesService::OnRestoreTimeout(uint64_t gen) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (shutdown_) return;
  coordinator_.OnRestoreTimeout(gen); NotifySpaces();
}
void CairnSpacesService::OnStoresLoaded(CairnSpacesStore s, CairnSessionArchiveStore a,
                                        StoreLoadOutcome outcome) {
  store_ = std::move(s); archive_store_ = std::move(a); loaded_ = true;
  coordinator_.OnStoreLoaded(outcome, store_.deletion_epoch());
  if (purge_requested_) { RunPendingPurge(); return; }
  Reconcile(); NotifySpaces(); NotifyArchive();
}

ParsedUrlInput CairnSpacesService::BuildParsedUrlInput(const GURL& url) {
  ParsedUrlInput p;
  if (!url.is_valid() || !url.SchemeIs("https")) return p;
  // GURL keeps canonical escapes, not the original navigation bytes.
  p.scheme = url.scheme(); p.host = url.host(); p.path = url.path();
  p.port = url.IntPort(); p.has_userinfo = url.has_username() || url.has_password();
  p.fragment = url.ref();
  if (!url.has_query() || url.query().empty()) return p;
  std::string_view q = url.query();
  for (;;) {
    const auto sep = q.find('&');
    const auto pair = q.substr(0, sep);
    const auto eq = pair.find('=');
    p.query.push_back({std::string(pair.substr(0, eq)),
                       eq == std::string_view::npos ? std::string()
                           : std::string(pair.substr(eq + 1))});
    if (sep == std::string_view::npos) break;
    q.remove_prefix(sep + 1);
  }
  return p;
}
std::vector<RawTabInput> CairnSpacesService::CollectSpaceRawTabs(BrowserWindowInterface* b,
    std::optional<tab_groups::TabGroupId> group) const {
  std::vector<RawTabInput> raw;
  if (!CanPersist() || !Eligible(b)) return raw;
  auto* m = b->GetTabStripModel();
  for (int i = 0; i < m->count(); ++i) {
    if (group && m->GetTabGroupForTab(i) != group) continue;
    auto* wc = m->GetWebContentsAt(i);
    if (UserContents(wc))
      raw.push_back({BuildParsedUrlInput(wc->GetLastCommittedURL()),
                     base::UTF16ToUTF8(wc->GetTitle())});
  }
  return raw;
}

void CairnSpacesService::Reconcile() {
  if (!loaded_ || shutdown_ || !marker_ready_ || restoring_ ||
      purge_running_ || purge_requested_ || purge_failed_) return;
  const bool first = coordinator_.phase() == RestorePhase::kReconcile;
  if (!first && !coordinator_.can_persist()) return;
  std::vector<LiveTabGroupInfo> live;
  struct Captured {
    std::string token, guid;
    std::vector<SavedTabRecord> tabs;
    std::string active;
  };
  std::vector<Captured> backups;
  if (browser_observation_.IsObserving()) {
    auto* sync = tab_groups::TabGroupSyncServiceFactory::GetForProfile(profile_);
    browser_observation_.GetSource()->ForEach([&](BrowserWindowInterface* b) {
      if (!Eligible(b)) return true;
      auto* m = b->GetTabStripModel();
      const auto* groups = m->group_model();
      if (!groups) return true;
      for (const auto& id : groups->ListTabGroups()) {
        const auto* g = groups->GetTabGroup(id);
        if (!g) continue;
        LiveTabGroupInfo info;
        Captured capture;
        info.tab_group_token = capture.token = id.ToString();
        size_t user_tabs = 0;
        const auto range = g->ListTabs();
        for (auto i = range.start(); i < range.end(); ++i) {
          const auto index = static_cast<int>(i);
          if (!m->ContainsIndex(index)) continue;
          auto* wc = m->GetWebContentsAt(index);
          if (!UserContents(wc)) continue;
          ++user_tabs;
          if (index == m->active_index()) {
            info.is_active = b->IsActive();
            info.active_relative_index = static_cast<int>(user_tabs - 1);
          }
          // Clearing history must not be re-captured by still-open pre-clear tabs
          // until they navigate to a new URL, without bricking future sessions.
          if (IsPurgedPreClearTab(wc)) continue;
          const auto v = SanitizeUrlForPersistence(BuildParsedUrlInput(wc->GetLastCommittedURL()),
                                                   PersistContext::kAutoSpaceBackup);
          if (v.action == UrlPolicyAction::kDrop) continue;
          const GURL canonical_gurl(v.canonical_url);
          if (!canonical_gurl.is_valid() || !canonical_gurl.SchemeIs("https")) continue;
          const auto key = base::NumberToString(capture.tabs.size() + 1);
          const std::string host(canonical_gurl.host());
          if (index == m->active_index()) capture.active = key;
          capture.tabs.push_back({key, v.canonical_url,
                                  SanitizeTitle(host + " #" + key, 128),
                                  m->IsTabPinned(index)});
        }
        if (!user_tabs) continue;
        if (const auto* visuals = g->visual_data()) {
          info.name = SanitizeTitle(base::UTF16ToUTF8(visuals->title()), 128);
          info.color_id = static_cast<int>(visuals->color());
        }
        if (sync) {
          if (auto saved = sync->GetGroup(id))
            info.group_guid = saved->saved_guid().AsLowercaseString();
        }
        capture.guid = info.group_guid;
        live.push_back(std::move(info)); backups.push_back(std::move(capture));
      }
      return true;
    });
  }
  std::set<std::string> tokens;
  std::set<std::string> guids;
  for (const auto& group : live) {
    if (!tokens.insert(group.tab_group_token).second ||
        (!group.group_guid.empty() && !guids.insert(group.group_guid).second)) {
      // Do not publish partial identities or tab backups on ambiguity.
      return;
    }
  }
  const bool preserve = coordinator_.preserve_unmatched() || !store_.spaces().empty();
  store_.SyncWithLiveGroups(live, coordinator_.preserve_on_empty(), preserve);
  for (auto& backup : backups) {
    const auto* space = store_.FindByTabGroupToken(backup.token);
    if (!space || space->group_guid != backup.guid ||
        (!backup.guid.empty() && store_.FindByGroupGuid(backup.guid) != space)) continue;
    const std::string id = space->id;
    store_.SetSpaceTabs(id, std::move(backup.tabs), std::move(backup.active));
  }
  if (first) {
    coordinator_.OnReconcileCompleted(!live.empty());
    ScheduleCapture();
  }
  NotifySpaces();
}
void CairnSpacesService::ScheduleCapture() {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (!CanPersist() || restoring_) return;
  if (auto ticket = coordinator_.IssueWriteTicket()) {
    pending_spaces_ticket_ = *ticket;
    spaces_debounce_.Start(FROM_HERE, base::Seconds(1),
        base::BindOnce(&CairnSpacesService::FlushSpaces, weak_factory_.GetWeakPtr(), *ticket));
  }
  if (!archive_store_.auto_archive_enabled()) return;
  if (auto auto_ticket = coordinator_.IssueWriteTicket()) {
    auto_debounce_.Start(FROM_HERE, base::Seconds(30),
        base::BindOnce(&CairnSpacesService::CaptureAuto, weak_factory_.GetWeakPtr(), *auto_ticket));
    if (!auto_max_.IsRunning()) {
      auto_max_.Start(FROM_HERE, base::Minutes(2),
          base::BindOnce(&CairnSpacesService::CaptureAuto, weak_factory_.GetWeakPtr(), *auto_ticket));
    }
  }
}
void CairnSpacesService::FlushSpaces(WriteTicket ticket) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  pending_spaces_ticket_.reset();
  if (!CanPersist() || !coordinator_.IsWriteTicketValid(ticket)) return;
  Reconcile();
  if (!CanPersist() || !coordinator_.IsWriteTicketValid(ticket)) return;
  io_task_runner_->PostTask(FROM_HERE,
      base::BindOnce(base::IgnoreResult(&WriteSpacesOnIo), profile_path_,
                     store_.SerializeToJson(), io_fence_, io_fence_->load()));
}
void CairnSpacesService::FlushArchive(WriteTicket ticket) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (!CanPersist() || archive_store_.is_read_only() ||
      !coordinator_.IsWriteTicketValid(ticket)) return;
  io_task_runner_->PostTask(FROM_HERE,
      base::BindOnce(base::IgnoreResult(&SaveArchiveOnIo), profile_path_,
                     archive_store_, io_fence_, io_fence_->load()));
}
void CairnSpacesService::CaptureAuto(WriteTicket ticket) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  auto_debounce_.Stop(); auto_max_.Stop();
  if (!CanPersist() || !coordinator_.IsWriteTicketValid(ticket) ||
      !archive_store_.auto_archive_enabled() || !browser_observation_.IsObserving()) return;
  std::vector<RawTabInput> tabs;
  browser_observation_.GetSource()->ForEach([&](BrowserWindowInterface* browser) {
    if (!Eligible(browser)) return true;
    auto* m = browser->GetTabStripModel();
    for (int i = 0; i < m->count(); ++i) {
      auto* wc = m->GetWebContentsAt(i);
      if (UserContents(wc) && !IsPurgedPreClearTab(wc)) {
        tabs.push_back({BuildParsedUrlInput(wc->GetLastCommittedURL()),
                        base::UTF16ToUTF8(wc->GetTitle())});
      }
    }
    return true;
  });
  const uint64_t before = archive_store_.revision();
  const auto now = base::Time::Now().InMillisecondsSinceUnixEpoch();
  if (now < 0) return;
  archive_store_.AddAutoSnapshot({}, tabs, static_cast<uint64_t>(now));
  if (before != archive_store_.revision()) { FlushArchive(ticket); NotifyArchive(); }
}
SnapshotPreview CairnSpacesService::PreviewSpaceSnapshot(BrowserWindowInterface* b,
    std::optional<tab_groups::TabGroupId> group, bool fallback, bool titles) const {
  return PreviewTabs(CollectSpaceRawTabs(b, group), SnapshotKind::kManual, fallback, titles);
}
SaveSnapshotResult CairnSpacesService::SaveManualSpaceSnapshot(BrowserWindowInterface* b,
    std::optional<tab_groups::TabGroupId> group, std::string_view name, bool fallback, bool titles) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (!CanPersist() || !Eligible(b)) return SaveSnapshotResult::kReadOnly;
  auto ticket = coordinator_.IssueWriteTicket();
  if (!ticket) return SaveSnapshotResult::kReadOnly;
  const auto now = base::Time::Now().InMillisecondsSinceUnixEpoch();
  if (now < 0) return SaveSnapshotResult::kStorageCapExceeded;
  std::string space_name;
  auto* groups = b->GetTabStripModel()->group_model();
  if (group && groups && groups->ContainsTabGroup(*group)) {
    if (const auto* v = groups->GetTabGroup(*group)->visual_data())
      space_name = base::UTF16ToUTF8(v->title());
  }
  auto result = archive_store_.AddManualSnapshot(
      name, space_name, CollectSpaceRawTabs(b, group), static_cast<uint64_t>(now), fallback, titles);
  if (result == SaveSnapshotResult::kOk) { FlushArchive(*ticket); NotifyArchive(); }
  return result;
}
bool CairnSpacesService::ReserveRestore(std::string_view kind, std::string_view id) {
  if (!CanPersist() || restoring_ || id.empty() || id.size() > 128) return false;
  const std::string key = std::string(kind) + ":" + std::string(id);
  const auto now = base::TimeTicks::Now();
  std::erase_if(recent_restores_, [&](const auto& entry) {
    return now - entry.second >= base::Seconds(1);
  });
  if (recent_restores_.size() >= 256) return false;
  return recent_restores_.emplace(key, now).second;
}
std::optional<tab_groups::TabGroupId> CairnSpacesService::OpenUrls(
    BrowserWindowInterface* b,
    const std::vector<std::string>& urls,
    bool group) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (!CanPersist() || !Eligible(b) || urls.empty() ||
      urls.size() > CairnSpacesStore::kMaxTabsPerSpace ||
      (group && !b->GetTabStripModel()->SupportsTabGroups())) return std::nullopt;
  std::vector<GURL> parsed;
  parsed.reserve(urls.size());
  for (const auto& raw : urls) {
    GURL url(raw);
    if (!url.is_valid() || !url.SchemeIs("https") ||
        url.has_username() || url.has_password() || url.spec() != raw) {
      return std::nullopt;
    }
    parsed.push_back(std::move(url));
  }
  auto self = weak_factory_.GetWeakPtr();
  auto destination = b->GetWeakPtr();
  std::optional<tab_groups::TabGroupId> created_group;
  {
    base::AutoReset<bool> busy(&restoring_, true);
    std::vector<base::WeakPtr<content::WebContents>> added;
    added.reserve(parsed.size());
    for (size_t i = 0; i < parsed.size(); ++i) {
      if (!self || !destination || !CanPersist() || !Eligible(destination.get()))
        return std::nullopt;
      auto* wc = chrome::AddAndReturnTabAt(destination.get(), parsed[i], -1, i == 0);
      if (!self || !destination || !wc ||
          destination->GetTabStripModel()->GetIndexOfWebContents(wc) < 0)
        return std::nullopt;
      added.push_back(wc->GetWeakPtr());
    }
    if (group) {
      auto* m = destination->GetTabStripModel();
      std::vector<int> indices;
      indices.reserve(added.size());
      for (const auto& tab : added) {
        if (!tab) return std::nullopt;
        const int idx = m->GetIndexOfWebContents(tab.get());
        if (idx < 0) return std::nullopt;
        indices.push_back(idx);
      }
      std::sort(indices.begin(), indices.end());
      if (std::adjacent_find(indices.begin(), indices.end()) != indices.end())
        return std::nullopt;
      created_group = m->AddToNewGroup(indices);
    }
  }
  if (!self) return std::nullopt;
  ScheduleCapture();
  return created_group.has_value() ? created_group : std::optional<tab_groups::TabGroupId>(tab_groups::TabGroupId::CreateEmpty());
}
bool CairnSpacesService::RestoreArchiveSnapshot(BrowserWindowInterface* b,
                                                std::string_view id, bool group) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (!Eligible(b) || !ReserveRestore("archive", id)) return false;
  const auto op = archive_store_.AllocateRestoreOperationId();
  const auto urls = archive_store_.ExtractVerifiedRestoreUrls(id, op);
  if (urls.empty()) return false;
  std::string snap_name;
  for (const auto& s : archive_store_.snapshots()) {
    if (s.id == id) { snap_name = !s.name.empty() ? s.name : s.space_name; break; }
  }
  auto created = OpenUrls(b, urls, group);
  if (!created) return false;
  if (group && !created->is_empty() && !snap_name.empty()) {
    if (auto* m = b->GetTabStripModel(); m && m->group_model() &&
        m->group_model()->ContainsTabGroup(*created)) {
      m->ChangeTabGroupVisuals(
          *created, tab_groups::TabGroupVisualData(
                        base::UTF8ToUTF16(snap_name),
                        tab_groups::TabGroupColorId::kBlue, /*is_collapsed=*/false));
    }
  }
  return true;
}
bool CairnSpacesService::RestoreUnmatchedSpace(BrowserWindowInterface* b, std::string_view id) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (!Eligible(b) || !ReserveRestore("space", id)) return false;
  const auto* space = store_.FindById(id);
  if (!space || !space->tab_group_token.empty()) return false;
  const std::string saved_name = space->name;
  const int saved_color = space->color_id;
  std::vector<std::string> urls;
  for (const auto& tab : space->tabs) {
    GURL url(tab.url);
    if (!url.is_valid() || !url.SchemeIs("https")) return false;
    const auto v = SanitizeUrlForPersistence(BuildParsedUrlInput(url),
                                             PersistContext::kAutoSpaceBackup);
    if (v.action == UrlPolicyAction::kDrop || v.canonical_url != tab.url) return false;
    urls.push_back(tab.url);
  }
  auto created = OpenUrls(b, urls, true);
  if (!created || created->is_empty()) return false;
  if (auto* m = b->GetTabStripModel(); m && m->group_model() &&
      m->group_model()->ContainsTabGroup(*created)) {
    const auto color =
        saved_color >= 0 &&
                saved_color < static_cast<int>(tab_groups::TabGroupColorId::kNumEntries)
            ? static_cast<tab_groups::TabGroupColorId>(saved_color)
            : tab_groups::TabGroupColorId::kGrey;
    m->ChangeTabGroupVisuals(
        *created, tab_groups::TabGroupVisualData(base::UTF8ToUTF16(saved_name),
                                                 color, /*is_collapsed=*/false));
  }
  return true;
}
bool CairnSpacesService::SetAutoArchiveEnabled(bool on) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (!CanPersist()) return false;
  auto ticket = coordinator_.IssueWriteTicket();
  if (!ticket || !archive_store_.SetAutoArchiveEnabled(on)) return false;
  if (!on) { auto_debounce_.Stop(); auto_max_.Stop(); }
  FlushArchive(*ticket); ScheduleCapture(); NotifyArchive(); return true;
}
void CairnSpacesService::PurgeForHistoryClear(bool all, base::OnceClosure done) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (shutdown_) {
    if (done) std::move(done).Run();
    return;
  }
  io_fence_->fetch_add(1);
  spaces_debounce_.Stop(); pending_spaces_ticket_.reset();
  auto_debounce_.Stop(); auto_max_.Stop();
  SnapshotOpenTabsAsPurged();
  purge_requested_ = true; purge_manual_ |= all;
  if (done) purge_callbacks_.push_back(std::move(done));
  if (!loaded_) {
    io_task_runner_->PostTask(
        FROM_HERE, base::BindOnce(&MarkJointPurgeOnIo, profile_path_, purge_manual_));
    return;
  }
  RunPendingPurge();
}
void CairnSpacesService::RunPendingPurge() {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (!loaded_ || purge_running_ || !purge_requested_ || shutdown_) return;
  const auto epoch = coordinator_.BeginHistoryPurgeFence();
  if (!epoch || !store_.PurgeAllBackupTabs(*epoch)) {
    purge_failed_ = true;
    io_task_runner_->PostTask(
        FROM_HERE, base::BindOnce(&MarkJointPurgeOnIo, profile_path_, purge_manual_));
    auto callbacks = std::move(purge_callbacks_);
    NotifySpaces(); NotifyArchive();
    for (auto& done : callbacks) std::move(done).Run();
    return;
  }
  purge_running_ = true; purge_requested_ = false;
  const bool all = std::exchange(purge_manual_, false);
  const bool posted = io_task_runner_->PostTaskAndReplyWithResult(FROM_HERE,
      base::BindOnce(&PurgeOnIo, profile_path_, store_.SerializeToJson(), *epoch, archive_store_, all),
      base::BindOnce([](base::WeakPtr<CairnSpacesService> self, bool all, PurgeResult r) {
        if (!self) return;
        if (!r.ok) {
          self->purge_requested_ = true;
          self->purge_manual_ |= all;
        }
        self->OnPurgeFinished(std::move(r.archive), r.ok);
      }, weak_factory_.GetWeakPtr(), all));
  if (!posted) {
    purge_running_ = false; purge_requested_ = true; purge_manual_ |= all; purge_failed_ = true;
    auto callbacks = std::move(purge_callbacks_);
    NotifySpaces(); NotifyArchive();
    for (auto& done : callbacks) std::move(done).Run();
  }
}
void CairnSpacesService::OnPurgeFinished(CairnSessionArchiveStore archive, bool ok) {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  purge_running_ = false; purge_failed_ = !ok;
  if (ok) {
    archive_store_ = std::move(archive);
    if (purge_requested_) { RunPendingPurge(); return; }
  }
  auto callbacks = std::move(purge_callbacks_);
  NotifySpaces(); NotifyArchive();
  for (auto& done : callbacks) std::move(done).Run();
}
void CairnSpacesService::Shutdown() {
  DCHECK_CALLED_ON_VALID_SEQUENCE(sequence_checker_);
  if (shutdown_) return;
  if (spaces_debounce_.IsRunning() && pending_spaces_ticket_.has_value() &&
      CanPersist() && coordinator_.IsWriteTicketValid(*pending_spaces_ticket_)) {
    io_task_runner_->PostTask(FROM_HERE,
        base::BindOnce(base::IgnoreResult(&WriteSpacesOnIo), profile_path_,
                       store_.SerializeToJson(), io_fence_, io_fence_->load()));
  }
  if (purge_requested_ && !purge_running_) {
    io_task_runner_->PostTask(
        FROM_HERE, base::BindOnce(&MarkJointPurgeOnIo, profile_path_, purge_manual_));
  }
  shutdown_ = true;
  restore_timeout_.Stop(); spaces_debounce_.Stop(); auto_debounce_.Stop(); auto_max_.Stop();
  pending_spaces_ticket_.reset();
  restore_subscription_ = {};
  browser_observation_.Reset();
  TabStripModelObserver::StopObservingAll(this);
  observed_models_.clear();
  weak_factory_.InvalidateWeakPtrs();
  auto callbacks = std::move(purge_callbacks_);
  for (auto& done : callbacks) std::move(done).Run();
}
}  // namespace cairn
