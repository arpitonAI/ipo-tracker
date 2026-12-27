import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  Building2,
  CheckCircle2,
  Clock,
  Cloud,
  Download,
  Home,
  LogOut,
  RefreshCw,
  Layers,
  Lock,
  RotateCcw,
  ShieldCheck,
  Database,
  Unlock,
  Upload,
  UserCircle2,
  Users,
  Wallet,
  X,
} from "lucide-react";
import { CapitalLedgerEngine } from "./engine/ledger";
import { createSeededEngine } from "./engine/seed";
import {
  migrateV1ToV2,
  V1_BACKUP_PRESERVE_KEY,
  V1_LOCALSTORAGE_KEY,
} from "./engine/migrate";
import {
  buildCloudVaultDocument,
  completeRedirectSignIn,
  SyncConflictError,
  decryptCloudVaultDocument,
  evaluateSyncAction,
  flushOfflineOutbox,
  getOrCreateDeviceId,
  loadLocalEncryptedCache,
  loadOfflineOutbox,
  pushCloudVault,
  saveLocalEncryptedCache,
  saveOfflineOutbox,
  signInWithGoogle,
  signOutFromGoogle,
  subscribeAuth,
  subscribeCloudVault,
  type CloudVaultDocument,
  type SyncStatus,
} from "./services/firebaseSync";
import { fetchLiveIpoFeed, mergeLiveFeedIntoEngine } from "./services/ipoFeed";
import type { User } from "firebase/auth";
import { decryptBackup, encryptBackup, MIN_PASSPHRASE_LENGTH } from "./engine/backup";
import {
  calculateLotAmountPaisa,
  calculateMainboardBounds,
  calculateSmeBounds,
  defaultLotsForCategory,
  getCategoryLotRange,
  getDiscountForCategory,
  resolveRuleProfile,
} from "./engine/rules";
import {
  AllotmentStatus,
  ApplicationCategory,
  ReconciliationStatus,
  formatINR,
  parseRupeeInputToPaisa,
} from "./engine/types";

type PrimaryTab = "home" | "ipos" | "investors" | "capital";
type IpoSubTab = "applications" | "allotments" | "capital";

const AUTO_LOCK_MS = 5 * 60 * 1000;

/**
 * Pure UI reset state applied on successful backup restore (ChatGPT Pass 4 note).
 * Exported for deterministic regression testing.
 */
export function getPostRestoreUiReset() {
  return {
    activeIpoId: null as string | null,
    sheetAppId: null as string | null,
    detailAppId: null as string | null,
    bulkDelayError: null as string | null,
    selectedIds: new Set<string>(),
    selectMode: false,
    summarySheetOpen: false,
    planErrors: [] as Array<{ investor: string; reason: string }>,
  };
}

function formatReconciliationLabel(status: ReconciliationStatus): string {
  const map: Record<ReconciliationStatus, string> = {
    PLANNED_ONLY: "Planned",
    MANDATE_FAILED: "Mandate failed",
    BLOCKED_ACTIVE: "Active blocked",
    AWAITING_ALLOTMENT_RESULT: "Awaiting result",
    AWAITING_BANK_DEBIT: "Awaiting debit",
    AWAITING_BANK_RELEASE: "Awaiting release",
    AUTO_SETTLED_TIMELINE: "Auto-settled",
    MATCHED: "Bank-verified",
    UNDER_DEBITED: "Under-debited",
    DEBIT_MISMATCH: "Debit mismatch",
    RELEASE_MISMATCH: "Release mismatch",
    PARTIALLY_REFUNDED: "Partial refund",
    BANK_EXCEPTION_FLAGGED: "Bank delay",
    REFUNDED: "Refunded",
  };
  return map[status] ?? status;
}

function formatAllotmentLabel(status: AllotmentStatus): string {
  const map: Record<AllotmentStatus, string> = {
    not_checked: "Not checked",
    checking: "Checking",
    allotted: "Allotted",
    partial: "Partial",
    not_allotted: "Not allotted",
    verification_required: "Needs check",
    error_unavailable: "Registrar unavailable",
  };
  return map[status] ?? status;
}

function formatIpoStatusLabel(status: string): string {
  const map: Record<string, string> = {
    open: "Open",
    allotment_announced: "Allotment out",
    post_unlock: "Post-unlock",
    closed: "Closed",
    withdrawn: "Withdrawn",
  };
  return map[status] ?? status;
}

export interface AppProps {
  clock?: () => string;
}

export default function App({ clock }: AppProps = {}) {
  const nowIso = () => (clock ? clock() : new Date().toISOString());
  const todayDateStr = () => nowIso().slice(0, 10);
  const [engine] = useState(() => {
    // Start with an empty production ledger unless user explicitly loads demo data or restores/migrates.
    const e = new CapitalLedgerEngine();
    e.syncTimelineEstimates(nowIso());
    return e;
  });
  const [hasUserData, setHasUserData] = useState(false);
  const [tick, setTick] = useState(0);
  // Every UI mutation re-syncs timeline estimate audit events (reverse + re-record, never throws).
  const refresh = () => {
    engine.syncTimelineEstimates(nowIso());
    setTick((t) => t + 1);
  };

  const [primaryTab, setPrimaryTab] = useState<PrimaryTab>("home");
  const [activeIpoId, setActiveIpoId] = useState<string | null>(null);
  const [ipoSubTab, setIpoSubTab] = useState<IpoSubTab>("applications");

  // Auto-lock 5-minute prototype demo
  const [locked, setLocked] = useState(false);
  const [autoLockEnabled, setAutoLockEnabled] = useState(true);

  // Account, Live Multi-Device Sync & Encrypted Backup/Restore Drawer (top-right)
  const [accountDrawerOpen, setAccountDrawerOpen] = useState(false);
  const [authUser, setAuthUser] = useState<User | null>(null);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>("signed_out");
  const [syncPassphrase, setSyncPassphrase] = useState("");
  const [syncMessage, setSyncMessage] = useState<string>("");
  const [cloudVaultDoc, setCloudVaultDoc] = useState<CloudVaultDocument | null>(null);
  const [localBaseRevision, setLocalBaseRevision] = useState<number>(0);
  const [localDirty, setLocalDirty] = useState<boolean>(false);
  const [deviceId] = useState<string>(() => getOrCreateDeviceId());
  const [feedMessage, setFeedMessage] = useState<string>("");
  const [hasV1LocalData, setHasV1LocalData] = useState<boolean>(() => {
    try {
      return Boolean(typeof localStorage !== "undefined" && localStorage.getItem(V1_LOCALSTORAGE_KEY));
    } catch {
      return false;
    }
  });
  const [restoreJsonText, setRestoreJsonText] = useState("");
  const [backupStatusMsg, setBackupStatusMsg] = useState<string | null>(null);
  const [backupStatusError, setBackupStatusError] = useState(false);
  const [backupPassphrase, setBackupPassphrase] = useState("");
  const [restorePassphrase, setRestorePassphrase] = useState("");
  const [restoreFileText, setRestoreFileText] = useState("");
  const [restoreFileName, setRestoreFileName] = useState("");
  const lastActivityRef = useRef<number>(Date.now());

  // Search & filter state (strictly isolated from Home & Capital totals!)
  const [search, setSearch] = useState("");
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [filterPill, setFilterPill] = useState<"all" | "selected" | "unselected">("all");
  const [bankFilter, setBankFilter] = useState<string>("all");
  const [summarySheetOpen, setSummarySheetOpen] = useState(false);
  const [planErrors, setPlanErrors] = useState<Array<{ investor: string; reason: string }>>([]);

  // Draft lots keyed by `${invId}:${category}` so switching category never leaks lots!
  const [draftCategory, setDraftCategory] = useState<ApplicationCategory>("retail");
  const [draftLots, setDraftLots] = useState<Record<string, number>>({});

  // Exception / bank override bottom sheet (explicit Debit vs Release leg!)
  const [sheetAppId, setSheetAppId] = useState<string | null>(null);
  const [overrideLeg, setOverrideLeg] = useState<"debit" | "release">("release");
  const [overrideAmountRs, setOverrideAmountRs] = useState("");
  const [overrideRef, setOverrideRef] = useState("");
  const [overrideBankDate, setOverrideBankDate] = useState(() => todayDateStr());
  const [overrideReason, setOverrideReason] = useState("Bank ASBA hold still showing active");
  const [flagScope, setFlagScope] = useState<"release" | "both">("release");
  const [refundAmountRs, setRefundAmountRs] = useState("");
  // Inline error banners for engine guard errors (e.g. draft applications) instead of uncaught exceptions.
  const [sheetError, setSheetError] = useState<string | null>(null);
  const [bulkDelayError, setBulkDelayError] = useState<string | null>(null);

  // Application Detail Drawer (Allotments tab tap-to-inspect history + timeline)
  const [detailAppId, setDetailAppId] = useState<string | null>(null);

  const [toast, setToast] = useState<string | null>(null);
  const notify = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 3200);
  };

  // Full-ledger portfolio summary (mutually exclusive buckets — zero double-counting!)
  const portfolio = useMemo(() => {
    void tick;
    return engine.computePortfolioSummary(nowIso());
  }, [engine, tick]);

  const ipos = useMemo(() => {
    void tick;
    return [...engine.ipos.values()];
  }, [engine, tick]);

  const allApps = useMemo(() => {
    void tick;
    return [...engine.applications.values()];
  }, [engine, tick]);

  // Live investors from engine state (not the seed constant) so backup restores show restored investors everywhere.
  const liveInvestors = useMemo(() => {
    void tick;
    return [...engine.investors.values()].sort((a, b) => a.fullName.localeCompare(b.fullName));
  }, [engine, tick]);

  const activeIpo = activeIpoId ? engine.ipos.get(activeIpoId) ?? null : null;

  // Pending actions for Home
  const pendingActions = useMemo(() => {
    const items: Array<{ id: string; ipoId: string; title: string; detail: string; tone: "amber" | "red"; target: IpoSubTab }> = [];
    for (const app of allApps) {
      const pos = engine.computePosition(app.id, nowIso());
      if (pos.reconciliationStatus === "BANK_EXCEPTION_FLAGGED") {
        items.push({
          id: app.id,
          ipoId: app.ipoId,
          title: `${app.snapshot.investorFullName} — Bank delay`,
          detail: `${app.snapshot.ipoName} · ${app.snapshot.bankName} · ${formatINR(pos.pendingEffectivePaisa)} still blocked`,
          tone: "amber",
          target: "capital",
        });
      } else if (pos.reconciliationStatus === "DEBIT_MISMATCH" || pos.reconciliationStatus === "RELEASE_MISMATCH") {
        items.push({
          id: app.id,
          ipoId: app.ipoId,
          title: `${app.snapshot.investorFullName} — ${formatReconciliationLabel(pos.reconciliationStatus)}`,
          detail: `${app.snapshot.ipoName} · Bank debited ${formatINR(pos.bankConfirmedDebitedPaisa)} vs expected ${formatINR(pos.expectedDebitPaisa)}`,
          tone: "red",
          target: "capital",
        });
      } else if (app.allotmentStatus === "verification_required" || app.allotmentStatus === "error_unavailable") {
        items.push({
          id: app.id,
          ipoId: app.ipoId,
          title: `${app.snapshot.investorFullName} — ${formatAllotmentLabel(app.allotmentStatus)}`,
          detail: `${app.snapshot.ipoName} · Tap to verify allotment`,
          tone: "amber",
          target: "allotments",
        });
      }
    }
    return items;
  }, [allApps, engine, tick]);

  const openIpoWorkspace = (ipoId: string, subTab: IpoSubTab = "applications") => {
    setActiveIpoId(ipoId);
    setIpoSubTab(subTab);
    setSearch("");
    setSelectMode(false);
    setSelectedIds(new Set());
    setFilterPill("all");
    setBankFilter("all");
    setPlanErrors([]);
    setBulkDelayError(null);
    const ipo = engine.ipos.get(ipoId);
    if (ipo) {
      setDraftCategory(ipo.board === "sme" ? "sme_individual" : "retail");
    }
  };

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleDelay24h = (ipoId: string) => {
    const entry = engine.delayUnlockBy24h(ipoId, nowIso());
    refresh();
    notify(`Unlock delayed +24h to ${entry.newUnlockDatetime.slice(0, 16).replace("T", " ")} IST`);
  };

  const handleBulkFlagBankDelay = (ipoId: string) => {
    let count = 0;
    let skippedDrafts = 0;
    const failures: string[] = [];
    const bankDate = todayDateStr();
    for (const appId of selectedIds) {
      const app = engine.applications.get(appId);
      if (!app || app.ipoId !== ipoId) continue;
      if (!app.submitted) {
        skippedDrafts++;
        continue;
      }
      try {
        engine.appendCapitalEvent({
          idempotencyKey: `bulk-exc-${appId}-${Date.now()}-${count}`,
          applicationId: appId,
          type: "BANK_EXCEPTION_FLAGGED",
          amountPaisa: 0,
          bankTransactionDate: bankDate,
          serverReceivedAt: nowIso(),
          exceptionLeg: "release",
          exceptionReason: `Bulk bank delay flagged (${app.snapshot.bankName})`,
        });
        count++;
      } catch (err) {
        failures.push(`${app.snapshot.investorFullName}: ${err instanceof Error ? err.message : "rejected"}`);
      }
    }
    setSelectMode(false);
    setSelectedIds(new Set());
    refresh();
    const notes: string[] = [];
    if (skippedDrafts > 0) notes.push(`${skippedDrafts} draft application(s) skipped — drafts must be submitted first`);
    notes.push(...failures);
    setBulkDelayError(notes.length > 0 ? notes.join(". ") : null);
    notify(`Flagged bank delay on ${count} account(s)`);
  };

  const openExceptionSheet = (appId: string) => {
    const pos = engine.computePosition(appId, nowIso());
    setSheetAppId(appId);
    // Default leg intelligently: if release leg has pending/expected release and debit is already settled or 0, pick release; else debit
    const defaultLeg: "debit" | "release" =
      pos.expectedReleasePaisa > 0 && (pos.expectedDebitPaisa === 0 || pos.debitProvenance !== "none" || pos.exceptionLeg === "release")
        ? "release"
        : pos.expectedDebitPaisa > 0
        ? "debit"
        : "release";
    setOverrideLeg(defaultLeg);
    const defaultAmt =
      defaultLeg === "debit"
        ? Math.max(0, pos.expectedDebitPaisa - pos.bankConfirmedDebitedPaisa) || pos.expectedDebitPaisa
        : Math.max(0, pos.expectedReleasePaisa - pos.bankConfirmedReleasedPaisa) || pos.expectedReleasePaisa;
    setOverrideAmountRs(String(Math.round(defaultAmt / 100)));
    setOverrideRef(`BANK-SMS-${appId.slice(-4)}-${Date.now().toString().slice(-3)}`);
    setOverrideBankDate(todayDateStr());
    setOverrideReason("Bank ASBA hold still showing active");
    setFlagScope("release");
    setSheetError(null);
    const overDebit = Math.max(0, pos.bankConfirmedDebitedPaisa - pos.bankConfirmedRefundedPaisa - pos.expectedDebitPaisa);
    setRefundAmountRs(overDebit > 0 ? String(Math.round(overDebit / 100)) : "");
  };

  const setBackupStatus = (msg: string, isError = false) => {
    setBackupStatusMsg(msg);
    setBackupStatusError(isError);
  };

  // Real WebCrypto AES-256-GCM export (PBKDF2-SHA256, random 16-byte salt, random 12-byte IV)
  const handleExportEncryptedBackup = async () => {
    if (backupPassphrase.length < MIN_PASSPHRASE_LENGTH) {
      setBackupStatus(`Enter a backup passphrase of at least ${MIN_PASSPHRASE_LENGTH} characters.`, true);
      return;
    }
    try {
      const envelope = await encryptBackup(engine.exportState(), backupPassphrase, nowIso());
      const blob = new Blob([JSON.stringify(envelope, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `ipo-tracker-encrypted-backup-${todayDateStr()}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setBackupStatus(
        `Encrypted backup downloaded (AES-256-GCM, PBKDF2-SHA256): ${engine.applications.size} applications, ${engine.capitalEvents.length} ledger events. Keep the passphrase safe; it cannot be recovered.`
      );
    } catch (err) {
      setBackupStatus(err instanceof Error ? err.message : "Backup encryption failed.", true);
    }
  };

  // Real decrypt + validate + restore of prototype state
  const handleRestoreBackup = async (raw: string) => {
    if (!raw.trim()) {
      setBackupStatus("Choose a backup .json file or paste its contents first.", true);
      return;
    }
    try {
      const snapshot = await decryptBackup(raw, restorePassphrase);
      engine.restoreState(snapshot);
      // Gemini Pass 3 note: a restored backup may not contain the open IPO / application,
      // so clear the open workspace, sheets and row selections to avoid an empty view.
      setActiveIpoId(null);
      setSheetAppId(null);
      setDetailAppId(null);
      setBulkDelayError(null);
      const reset = getPostRestoreUiReset();
      setSelectedIds(reset.selectedIds);
      setSelectMode(reset.selectMode);
      setSummarySheetOpen(reset.summarySheetOpen);
      setPlanErrors(reset.planErrors);
      setHasUserData(true);
      setLocalDirty(true);
      setRestoreJsonText("");
      setRestoreFileText("");
      setRestoreFileName("");
      refresh();
      setBackupStatus(
        `Decrypted & restored backup: ${engine.applications.size} applications, ${engine.capitalEvents.length} ledger events, ${engine.ipos.size} IPOs.`
      );
    } catch (err) {
      setBackupStatus(err instanceof Error ? err.message : "Restore failed.", true);
    }
  };

  // Live Firebase Auth & multi-device encrypted Firestore vault sync
  useEffect(() => {
    completeRedirectSignIn().catch((err: unknown) => {
      setSyncStatus("error");
      setSyncMessage(err instanceof Error ? err.message : "Google redirect sign-in failed. Please try again.");
    });
    let unsubAuth: (() => void) | undefined;
    try {
      unsubAuth = subscribeAuth((u) => {
        setAuthUser(u);
        if (!u) {
          setCloudVaultDoc(null);
          setSyncStatus("signed_out");
          setSyncMessage("");
        } else {
          setSyncStatus((prev) => (prev === "signed_out" ? "locked_needs_passphrase" : prev));
        }
      });
    } catch {
      setSyncStatus("signed_out");
    }
    return () => {
      if (unsubAuth) unsubAuth();
    };
  }, []);

  useEffect(() => {
    if (!authUser) return;
    let unsubVault: (() => void) | undefined;
    try {
      unsubVault = subscribeCloudVault(
        authUser.uid,
        (docData) => {
          setCloudVaultDoc(docData);
          const decision = evaluateSyncAction(
            {
              hasLocalData: hasUserData || engine.applications.size > 0 || engine.investors.size > 0,
              baseRevision: localBaseRevision,
              dirty: localDirty,
              deviceId,
              updatedAt: nowIso(),
            },
            {
              exists: Boolean(docData),
              revision: docData?.revision ?? 0,
              deviceId: docData?.deviceId ?? "",
              updatedAt: docData?.updatedAt ?? "",
            }
          );
          if (decision === "CONFLICT") {
            setSyncStatus("conflict");
            setSyncMessage(
              localBaseRevision === 0
                ? `Sync conflict: this device has local data that was never linked to the cloud vault (cloud is at rev ${docData?.revision ?? 0}). Nothing was overwritten. Choose Keep Cloud, Keep Local, or Export Backup First.`
                : `Sync conflict: Cloud is at rev ${docData?.revision ?? 0} while this device has unsynced edits from rev ${localBaseRevision}. Choose Keep Cloud, Keep Local, or Export Backup First.`
            );
          } else if (decision === "PULL_CLOUD_REQUIRED" || decision === "PULL_CLOUD_AUTO") {
            if (syncPassphrase.length >= MIN_PASSPHRASE_LENGTH && docData) {
              void decryptCloudVaultDocument(docData, syncPassphrase)
                .then((snap) => {
                  engine.restoreState(snap);
                  setLocalBaseRevision(docData.revision);
                  setLocalDirty(false);
                  setHasUserData(true);
                  setSyncStatus("synced");
                  setSyncMessage(`Synced from cloud (rev ${docData.revision}).`);
                  refresh();
                })
                .catch(() => {
                  setSyncStatus("locked_needs_passphrase");
                  setSyncMessage("Enter your vault passphrase to decrypt and pull cloud data.");
                });
            } else {
              setSyncStatus("locked_needs_passphrase");
              setSyncMessage(`Cloud vault found (rev ${docData?.revision ?? 0}). Enter your passphrase to decrypt & pull.`);
            }
          } else if (decision === "NOOP_IN_SYNC") {
            setSyncStatus(loadOfflineOutbox() ? "pending_offline" : "synced");
          }
        },
        (err) => {
          setSyncStatus("error");
          setSyncMessage(err.message);
        }
      );
    } catch (err) {
      setSyncStatus("error");
      setSyncMessage(err instanceof Error ? err.message : "Cloud sync listener error.");
    }
    return () => {
      if (unsubVault) unsubVault();
    };
  }, [authUser, hasUserData, localBaseRevision, localDirty, syncPassphrase, deviceId]);

  // Auto-flush offline outbox whenever connectivity returns
  useEffect(() => {
    if (!authUser) return;
    const onOnline = () => {
      void flushOfflineOutbox(authUser.uid)
        .then((res) => {
          if (res.flushed && res.revision !== undefined) {
            setLocalBaseRevision(res.revision);
            setLocalDirty(false);
            setSyncStatus("synced");
            setSyncMessage(`Flushed offline changes to cloud (rev ${res.revision}).`);
          }
        })
        .catch((err) => {
          if (err instanceof SyncConflictError) {
            setSyncStatus("conflict");
            setSyncMessage(
              `Sync conflict: queued offline changes were based on rev ${err.expectedBaseRevision}, but the cloud is at rev ${err.actualCloudRevision}. The queued changes are kept on this device. Choose Keep Cloud, Keep Local, or Export Backup First.`
            );
            return;
          }
          setSyncStatus("pending_offline");
          setSyncMessage(err instanceof Error ? err.message : "Still offline; changes remain queued.");
        });
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [authUser]);

  // Load live NSE IPO feed non-destructively on mount
  const handleRefreshLiveFeed = async () => {
    try {
      const feed = await fetchLiveIpoFeed(import.meta.env.BASE_URL);
      const res = mergeLiveFeedIntoEngine(engine, feed, todayDateStr());
      refresh();
      setFeedMessage(
        `Live NSE feed synced: +${res.added} new, ${res.updated} updated (${res.skippedVerified} verified kept).${res.generated ? " Updated " + res.generated.slice(0, 10) : ""}`
      );
    } catch (err) {
      setFeedMessage(err instanceof Error ? err.message : "Could not load live NSE feed.");
    }
  };

  useEffect(() => {
    void handleRefreshLiveFeed();
    // Restore local encrypted cache metadata if present
    const cached = loadLocalEncryptedCache();
    if (cached) {
      setLocalBaseRevision(cached.baseRevision);
      setLocalDirty(cached.dirty);
    }
  }, []);

  const handleGoogleSignIn = async () => {
    try {
      setSyncStatus("syncing");
      setSyncMessage("Signing in with Google...");
      await signInWithGoogle();
    } catch (err) {
      setSyncStatus("error");
      setSyncMessage(err instanceof Error ? err.message : "Google sign-in failed.");
    }
  };

  const handleGoogleSignOut = async () => {
    try {
      await signOutFromGoogle();
      setSyncPassphrase("");
      setSyncStatus("signed_out");
      setSyncMessage("Signed out cleanly.");
    } catch (err) {
      setSyncMessage(err instanceof Error ? err.message : "Sign-out failed.");
    }
  };

  const handlePushToCloud = async (forceOverride = false) => {
    if (!authUser) return;
    if (syncPassphrase.length < MIN_PASSPHRASE_LENGTH) {
      setSyncMessage(`Enter a vault passphrase (min ${MIN_PASSPHRASE_LENGTH} chars) to encrypt before syncing.`);
      return;
    }
    const nextRev = Math.max(localBaseRevision, cloudVaultDoc?.revision ?? 0) + 1;
    const expectedBaseRevision = nextRev - 1;
    const preDecision = evaluateSyncAction(
      {
        hasLocalData: hasUserData || engine.applications.size > 0 || engine.investors.size > 0,
        baseRevision: localBaseRevision,
        dirty: localDirty,
        deviceId,
        updatedAt: nowIso(),
      },
      {
        exists: Boolean(cloudVaultDoc),
        revision: cloudVaultDoc?.revision ?? 0,
        deviceId: cloudVaultDoc?.deviceId ?? "",
        updatedAt: cloudVaultDoc?.updatedAt ?? "",
      }
    );
    if (
      !forceOverride &&
      (preDecision === "CONFLICT" ||
        (cloudVaultDoc && cloudVaultDoc.revision > localBaseRevision && localDirty))
    ) {
      setSyncStatus("conflict");
      setSyncMessage("Conflict detected — resolve by choosing Keep Cloud or Keep Local.");
      return;
    }
    try {
      setSyncStatus("syncing");
      const vaultDoc = await buildCloudVaultDocument({
        snapshot: engine.exportState(),
        passphrase: syncPassphrase,
        revision: nextRev,
        deviceId,
        nowIso: nowIso(),
      });
      const cacheSaved = saveLocalEncryptedCache({
        revision: vaultDoc.revision,
        baseRevision: vaultDoc.revision,
        dirty: false,
        deviceId,
        updatedAt: vaultDoc.updatedAt,
        encryptedPayload: vaultDoc.encryptedPayload,
        checksumSha256: vaultDoc.checksumSha256,
      });
      if (typeof navigator !== "undefined" && !navigator.onLine) {
        const queued = saveOfflineOutbox({ uid: authUser.uid, vaultDoc, expectedBaseRevision, queuedAt: nowIso() });
        if (!queued) {
          setSyncStatus("error");
          setSyncMessage(
            "Offline and browser storage is full or unavailable, so this change could not be queued for sync. Export a local encrypted backup (.json) now so nothing is lost."
          );
          return;
        }
        setSyncStatus("pending_offline");
        setSyncMessage(
          `Offline: encrypted rev ${vaultDoc.revision} queued and will sync automatically when back online.` +
            (cacheSaved ? "" : " Note: the local encrypted cache could not be saved (storage full or unavailable).")
        );
        return;
      }
      await pushCloudVault(authUser.uid, vaultDoc, expectedBaseRevision);
      setLocalBaseRevision(vaultDoc.revision);
      setLocalDirty(false);
      setHasUserData(true);
      setSyncStatus("synced");
      setSyncMessage(
        `Encrypted & synced to cloud (rev ${vaultDoc.revision}).` +
          (cacheSaved ? "" : " Note: the local encrypted cache could not be saved (browser storage full or unavailable); export a backup file.")
      );
    } catch (err) {
      if (err instanceof SyncConflictError) {
        setSyncStatus("conflict");
        setSyncMessage(
          `Sync conflict: this device expected cloud rev ${err.expectedBaseRevision}, but the cloud is at rev ${err.actualCloudRevision}. Nothing was overwritten. Choose Keep Cloud, Keep Local, or Export Backup First.`
        );
        return;
      }
      setSyncStatus("error");
      setSyncMessage(err instanceof Error ? err.message : "Cloud sync push failed.");
    }
  };

  const handlePullFromCloud = async () => {
    if (!cloudVaultDoc) {
      setSyncMessage("No cloud vault exists yet for this account.");
      return;
    }
    if (syncPassphrase.length < MIN_PASSPHRASE_LENGTH) {
      setSyncMessage(`Enter your vault passphrase (min ${MIN_PASSPHRASE_LENGTH} chars) to decrypt cloud data.`);
      return;
    }
    try {
      setSyncStatus("syncing");
      const snap = await decryptCloudVaultDocument(cloudVaultDoc, syncPassphrase);
      engine.restoreState(snap);
      const reset = getPostRestoreUiReset();
      setActiveIpoId(reset.activeIpoId);
      setSheetAppId(reset.sheetAppId);
      setDetailAppId(reset.detailAppId);
      setBulkDelayError(reset.bulkDelayError);
      setSelectedIds(reset.selectedIds);
      setSelectMode(reset.selectMode);
      setSummarySheetOpen(reset.summarySheetOpen);
      setPlanErrors(reset.planErrors);
      setLocalBaseRevision(cloudVaultDoc.revision);
      setLocalDirty(false);
      setHasUserData(true);
      setSyncStatus("synced");
      setSyncMessage(`Pulled & decrypted cloud vault (rev ${cloudVaultDoc.revision}).`);
      refresh();
    } catch (err) {
      setSyncStatus("locked_needs_passphrase");
      setSyncMessage(err instanceof Error ? err.message : "Decryption failed — check passphrase.");
    }
  };

  const handleMigrateV1Local = () => {
    try {
      const raw = localStorage.getItem(V1_LOCALSTORAGE_KEY);
      if (!raw) {
        setBackupStatus("No v1 data found in this browser.", true);
        return;
      }
      const parsed = JSON.parse(raw);
      const res = migrateV1ToV2(parsed, nowIso());
      // Non-destructive: preserve untouched v1 snapshot before switching!
      localStorage.setItem(V1_BACKUP_PRESERVE_KEY, res.rawV1Preserved);
      engine.restoreState(res.snapshot);
      const reset = getPostRestoreUiReset();
      setActiveIpoId(reset.activeIpoId);
      setSheetAppId(reset.sheetAppId);
      setDetailAppId(reset.detailAppId);
      setBulkDelayError(reset.bulkDelayError);
      setSelectedIds(reset.selectedIds);
      setSelectMode(reset.selectMode);
      setSummarySheetOpen(reset.summarySheetOpen);
      setPlanErrors(reset.planErrors);
      setHasUserData(true);
      setLocalDirty(true);
      setHasV1LocalData(false);
      refresh();
      setBackupStatus(
        `Migrated v1 -> v2: ${res.summary.investorsMigrated} investors, ${res.summary.iposMigrated} IPOs, ${res.summary.applicationsMigrated} apps. Original v1 backup preserved safely.`
      );
    } catch (err) {
      setBackupStatus(err instanceof Error ? err.message : "v1 migration failed.", true);
    }
  };

  const handleLoadSampleData = () => {
    const demo = createSeededEngine();
    demo.syncTimelineEstimates(nowIso());
    engine.restoreState(demo.exportState());
    setHasUserData(true);
    refresh();
    setBackupStatus("Loaded fictional sample workspace for exploration.");
  };

  useEffect(() => {
    if (!autoLockEnabled || locked) return;
    const KEY = "ipo-tracker-v2-last-activity";
    const mark = () => {
      const now = Date.now();
      lastActivityRef.current = now;
      try {
        localStorage.setItem(KEY, String(now));
      } catch {
        /* storage unavailable: fall back to in-memory timer */
      }
    };
    const readLast = () => {
      try {
        const v = Number(localStorage.getItem(KEY));
        if (v > 0) return Math.max(v, 0);
      } catch {
        /* ignore */
      }
      return lastActivityRef.current;
    };
    const check = () => {
      if (Date.now() - readLast() >= AUTO_LOCK_MS) setLocked(true);
    };
    mark();
    const events: Array<keyof WindowEventMap> = ["pointerdown", "pointermove", "keydown", "touchstart", "wheel", "scroll"];
    events.forEach((ev) => window.addEventListener(ev, mark, { passive: true }));
    const onVisible = () => {
      if (document.visibilityState === "visible") check();
    };
    document.addEventListener("visibilitychange", onVisible);
    const timer = window.setInterval(check, 5000);
    return () => {
      events.forEach((ev) => window.removeEventListener(ev, mark));
      document.removeEventListener("visibilitychange", onVisible);
      window.clearInterval(timer);
    };
  }, [autoLockEnabled, locked]);

  if (locked) {
    return (
      <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
        <div className="card" style={{ maxWidth: 380, width: "100%", textAlign: "center", padding: 28 }}>
          <Lock size={32} color="#0F172A" style={{ marginBottom: 12 }} />
          <div style={{ fontSize: 18, fontWeight: 700 }}>Session Auto-Locked</div>
          <div style={{ fontSize: 13, color: "#64748B", marginTop: 6, marginBottom: 18 }}>
            Auto-lock triggers after 5 minutes of inactivity. All prototype data shown is 100% fictional.
          </div>
          <button className="btn btn-primary" style={{ width: "100%" }} onClick={() => {
              lastActivityRef.current = Date.now();
              try {
                localStorage.setItem("ipo-tracker-prototype-last-activity", String(Date.now()));
              } catch {
                /* ignore */
              }
              setLocked(false);
            }}>
            <Unlock size={15} /> Unlock Vault
          </button>
        </div>
      </div>
    );
  }

  // -------------------------------------------------------------------------
  // Render IPO Workspace (NO double-nav — contextual top bar replaces bottom bar)
  // -------------------------------------------------------------------------
  const renderIpoWorkspace = () => {
    if (!activeIpo) return null;
    const ipoApps = allApps.filter((a) => a.ipoId === activeIpo.id);
    const profile = resolveRuleProfile(activeIpo.board, activeIpo.openDate, activeIpo.issuerRuleElection);
    const mbBounds = activeIpo.board === "mainboard" ? calculateMainboardBounds(activeIpo.upperBandPaisa, activeIpo.lotSize) : null;
    const smeBounds = activeIpo.board === "sme" ? calculateSmeBounds(activeIpo.upperBandPaisa, activeIpo.lotSize, profile) : null;
    const lotRange = getCategoryLotRange(activeIpo, draftCategory);

    // Applications tab — 25 A–Z investors with Select mode, bounded stepper, compact Max Retail
    const filteredInvestors = liveInvestors.filter((inv) => {
      const matchesSearch =
        !search.trim() ||
        inv.fullName.toLowerCase().includes(search.toLowerCase()) ||
        inv.banks[0].bankName.toLowerCase().includes(search.toLowerCase());
      const isSel = selectedIds.has(inv.id);
      const matchesPill = filterPill === "all" || (filterPill === "selected" ? isSel : !isSel);
      return matchesSearch && matchesPill;
    });

    const getLotsForInv = (invId: string) => {
      const key = `${invId}:${draftCategory}`;
      const raw = draftLots[key] ?? defaultLotsForCategory(activeIpo, draftCategory);
      const clampedMin = Math.max(lotRange.minLots, raw);
      return lotRange.maxLots !== null ? Math.min(lotRange.maxLots, clampedMin) : clampedMin;
    };

    const setLotsForInv = (invId: string, nextLots: number) => {
      const key = `${invId}:${draftCategory}`;
      const clampedMin = Math.max(lotRange.minLots, nextLots);
      const finalLots = lotRange.maxLots !== null ? Math.min(lotRange.maxLots, clampedMin) : clampedMin;
      setDraftLots((d) => ({ ...d, [key]: finalLots }));
    };

    const selectedDraftTotalPaisa = [...selectedIds].reduce((sum, invId) => {
      const lots = getLotsForInv(invId);
      const disc = getDiscountForCategory(activeIpo, draftCategory);
      return sum + calculateLotAmountPaisa(lots, activeIpo.lotSize, activeIpo.upperBandPaisa, disc);
    }, 0);

    // Allotments tab search filter
    const filteredAllotmentApps = ipoApps.filter(
      (a) =>
        !search.trim() ||
        a.snapshot.investorFullName.toLowerCase().includes(search.toLowerCase()) ||
        a.snapshot.bankName.toLowerCase().includes(search.toLowerCase())
    );

    // Capital tab groups + quick bank-route filter pills
    const ipoPositions = ipoApps.map((app) => ({
      app,
      pos: engine.computePosition(app.id, nowIso()),
    }));
    const bankCounts = new Map<string, number>();
    for (const { app } of ipoPositions) {
      bankCounts.set(app.snapshot.bankName, (bankCounts.get(app.snapshot.bankName) ?? 0) + 1);
    }

    const filteredIpoPositions = ipoPositions.filter(({ app }) => {
      const matchesSearch =
        !search.trim() ||
        app.snapshot.investorFullName.toLowerCase().includes(search.toLowerCase()) ||
        app.snapshot.bankName.toLowerCase().includes(search.toLowerCase());
      const matchesBank = bankFilter === "all" || app.snapshot.bankName === bankFilter;
      return matchesSearch && matchesBank;
    });

    const autoSettledRows = filteredIpoPositions.filter(({ pos }) => pos.state === "AUTO_SETTLED_TIMELINE");
    const exceptionRows = filteredIpoPositions.filter(({ pos }) => pos.state === "EXCEPTION");
    const bankVerifiedRows = filteredIpoPositions.filter(({ pos }) => pos.state === "SETTLED");
    const pendingRows = filteredIpoPositions.filter(
      ({ pos }) => pos.state === "PENDING_CONFIRMATION" || pos.state === "CONFIRMED_BLOCKED" || pos.state === "PLANNED"
    );

    const ipoBankVerifiedTotal = ipoPositions.reduce(
      (s, { pos }) => s + pos.bankConfirmedDebitedPaisa + pos.bankConfirmedReleasedPaisa,
      0
    );
    const ipoTimelineAutoTotal = ipoPositions.reduce(
      (s, { pos }) => s + pos.timelineAutoDebitedPaisa + pos.timelineAutoReleasedPaisa,
      0
    );

    const availableCategories: ApplicationCategory[] =
      activeIpo.board === "mainboard"
        ? [
            "retail",
            "snii",
            "bnii",
            ...(activeIpo.quotas.shareholder.enabled ? (["shareholder"] as ApplicationCategory[]) : []),
            ...(activeIpo.quotas.employee.enabled ? (["employee"] as ApplicationCategory[]) : []),
          ]
        : ["sme_individual", "snii", "bnii"];

    return (
      <>
        <div className={`top-bar ${selectMode ? "select-tinted" : ""}`}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
            <button className="btn btn-sm" onClick={() => setActiveIpoId(null)} aria-label="Back">
              <ArrowLeft size={15} />
            </button>
            <div style={{ minWidth: 0 }}>
              <div style={{ fontSize: 15, fontWeight: 700, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {activeIpo.name}
              </div>
              <div className="top-bar-sub" style={{ fontSize: 11, color: "#64748B" }}>
                {activeIpo.board.toUpperCase()} · {profile.id} · Upper {formatINR(activeIpo.upperBandPaisa)} · Lot {activeIpo.lotSize}
              </div>
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
            {ipoSubTab === "capital" && (
              <button className="btn btn-sm" onClick={() => handleDelay24h(activeIpo.id)}>
                <Clock size={13} /> +24h
              </button>
            )}
            {ipoSubTab !== "allotments" && (
              <button
                className={`btn btn-sm ${selectMode ? "btn-teal" : ""}`}
                onClick={() => {
                  setSelectMode((s) => !s);
                  setSelectedIds(new Set());
                }}
              >
                {selectMode ? `Done (${selectedIds.size})` : "Select"}
              </button>
            )}
          </div>
        </div>

        <div className="content">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            <div className="segmented">
              {(["applications", "allotments", "capital"] as IpoSubTab[]).map((t) => (
                <button
                  key={t}
                  className={`seg-btn ${ipoSubTab === t ? "active" : ""}`}
                  onClick={() => {
                    setIpoSubTab(t);
                    setSelectMode(false);
                    setSelectedIds(new Set());
                    setBankFilter("all");
                  }}
                >
                  {t === "applications" ? "Applications" : t === "allotments" ? "Allotments" : "Capital"}
                </button>
              ))}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <span className="badge badge-slate">
                Unlock: {activeIpo.asbaUnlockDatetime.slice(0, 16).replace("T", " ")} IST
              </span>
              <span className={`badge ${activeIpo.timelineStatus === "verified" ? "badge-green" : "badge-amber"}`}>
                Timeline {activeIpo.timelineStatus}
                {activeIpo.timelineStatus !== "verified" ? " · auto-settle paused" : ""}
              </span>
              {activeIpo.timelineStatus !== "verified" && (
                <button
                  className="btn btn-sm"
                  onClick={() => {
                    engine.verifyIpoTimeline({
                      ipoId: activeIpo.id,
                      verifiedAt: nowIso(),
                      source: "User confirmed revised timeline (prototype)",
                    });
                    refresh();
                    notify("Timeline marked verified — auto-settlement eligible again");
                  }}
                >
                  <ShieldCheck size={13} /> Mark timeline verified
                </button>
              )}
            </div>
          </div>

          {ipoSubTab === "applications" && (
            <>
              <div className="search-row">
                <input
                  className="search-input"
                  placeholder={`Search ${liveInvestors.length} investors or bank (selections stay kept)...`}
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
                {/* Dedicated Row 1: Category selector pills */}
                <div className="pill-row">
                  {availableCategories.map((cat) => (
                    <button
                      key={cat}
                      className={`pill pill-teal ${draftCategory === cat ? "active" : ""}`}
                      onClick={() => setDraftCategory(cat)}
                    >
                      {cat === "sme_individual" ? "SME Ind." : cat.toUpperCase()}
                    </button>
                  ))}
                </div>
                {/* Dedicated Row 2: All / Selected / Unselected filter pills */}
                <div className="pill-row">
                  <button className={`pill ${filterPill === "all" ? "active" : ""}`} onClick={() => setFilterPill("all")}>
                    All ({liveInvestors.length})
                  </button>
                  <button className={`pill ${filterPill === "selected" ? "active" : ""}`} onClick={() => setFilterPill("selected")}>
                    Selected ({selectedIds.size})
                  </button>
                  <button className={`pill ${filterPill === "unselected" ? "active" : ""}`} onClick={() => setFilterPill("unselected")}>
                    Unselected ({liveInvestors.length - selectedIds.size})
                  </button>
                </div>
              </div>

              <div className="card">
                {filteredInvestors.map((inv) => {
                  const existingApps = ipoApps.filter((a) => a.investorId === inv.id);
                  const isSel = selectedIds.has(inv.id);
                  const lots = getLotsForInv(inv.id);
                  const disc = getDiscountForCategory(activeIpo, draftCategory);
                  const amt = calculateLotAmountPaisa(lots, activeIpo.lotSize, activeIpo.upperBandPaisa, disc);

                  return (
                    <div key={inv.id} className="row-item">
                      <div className="row-left">
                        {selectMode && (
                          <input
                            type="checkbox"
                            checked={isSel}
                            onChange={() => toggleSelect(inv.id)}
                            style={{ marginTop: 3, width: 18, height: 18, accentColor: "#0D9488", flexShrink: 0 }}
                          />
                        )}
                        <div style={{ minWidth: 0 }}>
                          <div className="investor-name">{inv.fullName}</div>
                          <div style={{ fontSize: 12, color: "#64748B", marginTop: 2 }}>
                            {inv.banks[0].bankName} · {inv.demats[0].broker} · {inv.maskedPan}
                          </div>
                          {existingApps.length > 0 && (
                            <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginTop: 5 }}>
                              {existingApps.map((ea) => (
                                <span key={ea.id} className="badge badge-teal">
                                  {ea.category.toUpperCase()} · {ea.lots}L · {formatINR(ea.snapshot.appliedAmountPaisa)}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="row-right">
                        <div style={{ fontSize: 13, fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>
                          {formatINR(amt)}
                        </div>
                        <div className="stepper">
                          <button
                            disabled={lots <= lotRange.minLots}
                            onClick={() => setLotsForInv(inv.id, lots - 1)}
                            aria-label="Decrease lots"
                          >
                            −
                          </button>
                          <span>{lots}L</span>
                          <button
                            disabled={lotRange.maxLots !== null && lots >= lotRange.maxLots}
                            onClick={() => setLotsForInv(inv.id, lots + 1)}
                            aria-label="Increase lots"
                          >
                            +
                          </button>
                        </div>
                        {/* Compact Max (13L) stacked cleanly underneath so full names keep >= 55% width on 390px */}
                        {draftCategory === "retail" && mbBounds && (
                          <button
                            className="btn btn-sm"
                            style={{ padding: "3px 8px", minHeight: 26, fontSize: 11 }}
                            onClick={() => setLotsForInv(inv.id, mbBounds.retailMaxLots)}
                          >
                            Max ({mbBounds.retailMaxLots}L)
                          </button>
                        )}
                        {smeBounds && draftCategory === "sme_individual" && (
                          <div style={{ fontSize: 11, color: "#64748B" }}>SME {smeBounds.individualMinLots}L fixed</div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              {selectMode && (
                <div
                  className="floating-pill"
                  onClick={() => {
                    setPlanErrors([]);
                    setSummarySheetOpen(true);
                  }}
                >
                  <span>
                    {selectedIds.size} selected · {formatINR(selectedDraftTotalPaisa)}
                  </span>
                  <span style={{ color: "#5EEAD4" }}>Review Plan →</span>
                </div>
              )}
            </>
          )}

          {ipoSubTab === "allotments" && (
            <>
              <input
                className="search-input"
                placeholder="Search investor or bank in Allotments..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <div className="card">
                <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 8 }}>
                  Allotment Status ({filteredAllotmentApps.length} applications) — tap any row for history
                </div>
                {filteredAllotmentApps.map((app) => {
                  const tone =
                    app.allotmentStatus === "allotted"
                      ? "badge-green"
                      : app.allotmentStatus === "partial"
                      ? "badge-teal"
                      : app.allotmentStatus === "error_unavailable" || app.allotmentStatus === "verification_required"
                      ? "badge-amber"
                      : "badge-slate";
                  return (
                    <div
                      key={app.id}
                      className="row-item"
                      style={{ cursor: "pointer" }}
                      onClick={() => setDetailAppId(app.id)}
                    >
                      <div className="row-left">
                        <div>
                          <div className="investor-name">{app.snapshot.investorFullName}</div>
                          <div style={{ fontSize: 12, color: "#64748B", marginTop: 2 }}>
                            {app.category.toUpperCase()} · Applied {app.lots}L ({app.snapshot.sharesApplied} sh) · {app.snapshot.bankName}
                          </div>
                        </div>
                      </div>
                      <div className="row-right">
                        <span className={`badge ${tone}`}>{formatAllotmentLabel(app.allotmentStatus)}</span>
                        <div style={{ fontSize: 12, color: "#334155" }}>
                          {app.allottedShares > 0 ? `${app.allottedShares} shares` : "0 shares"}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}

          {ipoSubTab === "capital" && (
            <>
              <div className="card">
                <div style={{ fontSize: 13, fontWeight: 700 }}>Settlement Summary</div>
                <div style={{ fontSize: 12, color: "#64748B", marginTop: 4 }}>
                  Bank-verified: <strong>{formatINR(ipoBankVerifiedTotal)}</strong> · Auto-settled:{" "}
                  <strong>{formatINR(ipoTimelineAutoTotal)}</strong>
                </div>
                {selectMode && selectedIds.size > 0 && (
                  <div style={{ marginTop: 10 }}>
                    <button className="btn btn-sm btn-primary" onClick={() => handleBulkFlagBankDelay(activeIpo.id)}>
                      <AlertTriangle size={13} /> Flag bank delay ({selectedIds.size} selected)
                    </button>
                    <div style={{ fontSize: 11, color: "#64748B", marginTop: 6 }}>
                      Draft (unsubmitted) applications cannot be selected for bank-delay flagging.
                    </div>
                  </div>
                )}
                {bulkDelayError && (
                  <div
                    role="alert"
                    style={{
                      marginTop: 10,
                      fontSize: 12,
                      color: "#B91C1C",
                      background: "#FEF2F2",
                      border: "1px solid #FECACA",
                      borderRadius: 8,
                      padding: "8px 10px",
                    }}
                  >
                    {bulkDelayError}
                  </div>
                )}
              </div>

              <input
                className="search-input"
                placeholder="Search investor or bank in Capital tab..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />

              {/* Quick bank-route filter pills for 1-tap bulk bank-delay flagging */}
              {bankCounts.size > 1 && (
                <div className="pill-row">
                  <button
                    className={`pill ${bankFilter === "all" ? "active" : ""}`}
                    onClick={() => setBankFilter("all")}
                  >
                    All Banks ({ipoPositions.length})
                  </button>
                  {[...bankCounts.entries()].map(([bName, cnt]) => (
                    <button
                      key={bName}
                      className={`pill ${bankFilter === bName ? "active" : ""}`}
                      onClick={() => setBankFilter(bName)}
                    >
                      {bName} ({cnt})
                    </button>
                  ))}
                </div>
              )}

              {exceptionRows.length > 0 && (
                <div className="card">
                  <div style={{ fontSize: 13, fontWeight: 700, color: "#B45309", marginBottom: 6 }}>
                    Exceptions &amp; Bank Delays ({exceptionRows.length})
                  </div>
                  {exceptionRows.map(({ app, pos }) => (
                    <div key={app.id} className="row-item" style={{ cursor: "pointer" }} onClick={() => openExceptionSheet(app.id)}>
                      <div className="row-left">
                        <div>
                          <div className="investor-name">{app.snapshot.investorFullName}</div>
                          <div style={{ fontSize: 12, color: "#64748B", marginTop: 2 }}>
                            {app.snapshot.bankName} · {pos.exceptionReason ?? formatReconciliationLabel(pos.reconciliationStatus)}
                          </div>
                        </div>
                      </div>
                      <div className="row-right">
                        <span className="badge badge-amber">{formatReconciliationLabel(pos.reconciliationStatus)}</span>
                        <div style={{ fontSize: 12, fontWeight: 600 }}>
                          {pos.pendingEffectivePaisa > 0 ? `Pending ${formatINR(pos.pendingEffectivePaisa)}` : `Debited ${formatINR(pos.bankConfirmedDebitedPaisa)}`}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {pendingRows.length > 0 && (
                <div className="card">
                  <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 6 }}>
                    Pending / Active Blocked ({pendingRows.length})
                  </div>
                  {pendingRows.map(({ app, pos }) => (
                    <div
                      key={app.id}
                      className="row-item"
                      style={{ cursor: "pointer" }}
                      onClick={() =>
                        selectMode
                          ? app.submitted && toggleSelect(app.id)
                          : openExceptionSheet(app.id)
                      }
                    >
                      <div className="row-left">
                        {selectMode && (
                          <input
                            type="checkbox"
                            checked={app.submitted && selectedIds.has(app.id)}
                            disabled={!app.submitted}
                            title={app.submitted ? undefined : "Draft application — bank delay cannot be flagged until submitted"}
                            aria-label={app.submitted ? `Select ${app.snapshot.investorFullName}` : `${app.snapshot.investorFullName} is a draft`}
                            onChange={() => app.submitted && toggleSelect(app.id)}
                            onClick={(e) => e.stopPropagation()}
                            style={{
                              marginTop: 3,
                              width: 18,
                              height: 18,
                              accentColor: "#0D9488",
                              flexShrink: 0,
                              opacity: app.submitted ? 1 : 0.35,
                            }}
                          />
                        )}
                        <div>
                          <div className="investor-name">{app.snapshot.investorFullName}</div>
                          <div style={{ fontSize: 12, color: "#64748B", marginTop: 2 }}>
                            {app.snapshot.bankName} · Est. debit {formatINR(pos.expectedDebitPaisa)} · Bank pending
                          </div>
                        </div>
                      </div>
                      <div className="row-right">
                        <span className="badge badge-slate">{formatReconciliationLabel(pos.reconciliationStatus)}</span>
                        <div style={{ fontSize: 12, fontWeight: 600 }}>
                          {formatINR(pos.pendingEffectivePaisa || pos.confirmedBlockedPaisa)}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {autoSettledRows.length > 0 && (
                <div className="card">
                  <div style={{ fontSize: 13, fontWeight: 700, marginBottom: 6 }}>
                    Auto-settled ({autoSettledRows.length}) — tap any row for bank override
                  </div>
                  {autoSettledRows.map(({ app, pos }) => (
                    <div
                      key={app.id}
                      className="row-item"
                      style={{ cursor: "pointer" }}
                      onClick={() => (selectMode ? toggleSelect(app.id) : openExceptionSheet(app.id))}
                    >
                      <div className="row-left">
                        {selectMode && (
                          <input
                            type="checkbox"
                            checked={selectedIds.has(app.id)}
                            onChange={() => toggleSelect(app.id)}
                            onClick={(e) => e.stopPropagation()}
                            style={{ marginTop: 3, width: 18, height: 18, accentColor: "#0D9488", flexShrink: 0 }}
                          />
                        )}
                        <div>
                          <div className="investor-name">{app.snapshot.investorFullName}</div>
                          <div style={{ fontSize: 12, color: "#64748B", marginTop: 2 }}>
                            {app.snapshot.bankName} · {formatAllotmentLabel(app.allotmentStatus)}
                          </div>
                        </div>
                      </div>
                      <div className="row-right">
                        <span className="badge badge-slate">Auto-settled</span>
                        <div style={{ fontSize: 12, color: "#334155" }}>
                          {pos.timelineAutoDebitedPaisa > 0 ? `Deb ${formatINR(pos.timelineAutoDebitedPaisa)} ` : ""}
                          {pos.timelineAutoReleasedPaisa > 0 ? `Rel ${formatINR(pos.timelineAutoReleasedPaisa)}` : ""}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {bankVerifiedRows.length > 0 && (
                <div className="card">
                  <div style={{ fontSize: 13, fontWeight: 700, color: "#15803D", marginBottom: 6 }}>
                    Bank-verified ({bankVerifiedRows.length})
                  </div>
                  {bankVerifiedRows.map(({ app, pos }) => (
                    <div key={app.id} className="row-item" style={{ cursor: "pointer" }} onClick={() => openExceptionSheet(app.id)}>
                      <div className="row-left">
                        <div>
                          <div className="investor-name">{app.snapshot.investorFullName}</div>
                          <div style={{ fontSize: 12, color: "#64748B", marginTop: 2 }}>
                            {app.snapshot.bankName} · {formatReconciliationLabel(pos.reconciliationStatus)}
                          </div>
                        </div>
                      </div>
                      <div className="row-right">
                        <span className="badge badge-green">
                          <CheckCircle2 size={11} />{" "}
                          {pos.reconciliationStatus === "REFUNDED" ? "Refunded" : "Bank-verified"}
                        </span>
                        <div style={{ fontSize: 12, fontWeight: 600 }}>
                          {[
                            pos.bankConfirmedDebitedPaisa > 0 ? `Deb ${formatINR(pos.bankConfirmedDebitedPaisa)}` : "",
                            pos.bankConfirmedReleasedPaisa > 0 ? `Rel ${formatINR(pos.bankConfirmedReleasedPaisa)}` : "",
                            pos.bankConfirmedRefundedPaisa > 0 ? `Refund ${formatINR(pos.bankConfirmedRefundedPaisa)}` : "",
                          ]
                            .filter(Boolean)
                            .join(" · ") || "—"}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      </>
    );
  };

  // -------------------------------------------------------------------------
  // Render 4 Primary Destinations: Home, IPOs, Investors, Capital
  // -------------------------------------------------------------------------
  const renderPrimary = () => {
    if (primaryTab === "home") {
      return (
        <div className="content">
          <div className="card">
            <div style={{ fontSize: 12, color: "#64748B", fontWeight: 600 }}>CAPITAL SNAPSHOT (FULL LEDGER)</div>
            <div className="kpi-grid" style={{ marginTop: 12 }}>
              <div>
                <div className="kpi-label">Pending Confirmation</div>
                <div className="kpi-value">{formatINR(portfolio.totalPendingEffectivePaisa)}</div>
                <div className="kpi-sub">Awaiting unlock or exception</div>
              </div>
              <div>
                <div className="kpi-label">Active Blocked</div>
                <div className="kpi-value">{formatINR(portfolio.totalConfirmedBlockedPaisa)}</div>
                <div className="kpi-sub">Open &amp; unchecked IPOs</div>
              </div>
              <div>
                <div className="kpi-label">Timeline Auto-Settled</div>
                <div className="kpi-value">
                  {formatINR(portfolio.totalTimelineAutoDebitedPaisa + portfolio.totalTimelineAutoReleasedPaisa)}
                </div>
                <div className="kpi-sub">{portfolio.autoSettledCount} accounts · quiet estimate</div>
              </div>
              <div>
                <div className="kpi-label">Exceptions</div>
                <div className="kpi-value" style={{ color: portfolio.exceptionCount > 0 ? "#B45309" : "#0F172A" }}>
                  {portfolio.exceptionCount}
                </div>
                <div className="kpi-sub">Bank delays / mismatches</div>
              </div>
            </div>
            <div style={{ fontSize: 12, color: "#64748B", marginTop: 12, paddingTop: 10, borderTop: "1px solid #F1F5F9" }}>
              Bank-verified settled: <strong>{formatINR(portfolio.totalBankVerifiedDebitedPaisa + portfolio.totalBankVerifiedReleasedPaisa)}</strong> ({portfolio.bankVerifiedSettledCount} accounts) · Planned: <strong>{formatINR(portfolio.totalPlannedPaisa)}</strong>
              {portfolio.totalRefundedPaisa > 0 && (
                <> · Refunded: <strong>{formatINR(portfolio.totalRefundedPaisa)}</strong></>
              )}
            </div>
          </div>

          <div className="card">
            <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 8 }}>Pending Actions ({pendingActions.length})</div>
            {pendingActions.map((act) => (
              <div
                key={act.id}
                className="row-item"
                style={{ cursor: "pointer" }}
                onClick={() => openIpoWorkspace(act.ipoId, act.target)}
              >
                <div className="row-left">
                  <div>
                    <div className="investor-name">{act.title}</div>
                    <div style={{ fontSize: 12, color: "#64748B", marginTop: 2 }}>{act.detail}</div>
                  </div>
                </div>
                <span className={`badge ${act.tone === "red" ? "badge-red" : "badge-amber"}`}>Review</span>
              </div>
            ))}
          </div>

          <div className="card">
            <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 8 }}>Active &amp; Recent IPOs ({ipos.length})</div>
            {ipos.map((ipo) => (
              <div
                key={ipo.id}
                className="row-item"
                style={{ cursor: "pointer" }}
                onClick={() => openIpoWorkspace(ipo.id, ipo.status === "post_unlock" ? "capital" : "applications")}
              >
                <div className="row-left">
                  <div>
                    <div className="investor-name">{ipo.name}</div>
                    <div style={{ fontSize: 12, color: "#64748B", marginTop: 2 }}>
                      {ipo.board.toUpperCase()} · Upper {formatINR(ipo.upperBandPaisa)} · Lot {ipo.lotSize} · Unlock {ipo.asbaUnlockDatetime.slice(0, 10)}
                    </div>
                  </div>
                </div>
                <span className={`badge ${ipo.status === "open" ? "badge-teal" : ipo.status === "post_unlock" ? "badge-slate" : "badge-green"}`}>
                  {formatIpoStatusLabel(ipo.status)}
                </span>
              </div>
            ))}
          </div>
        </div>
      );
    }

    if (primaryTab === "ipos") {
      return (
        <div className="content">
          {ipos.map((ipo) => {
            const count = allApps.filter((a) => a.ipoId === ipo.id).length;
            return (
              <div key={ipo.id} className="card" style={{ cursor: "pointer" }} onClick={() => openIpoWorkspace(ipo.id)}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10 }}>
                  <div>
                    <div className="investor-name" style={{ fontSize: 16 }}>{ipo.name}</div>
                    <div style={{ fontSize: 12, color: "#64748B", marginTop: 4 }}>
                      {ipo.board.toUpperCase()} · Band {formatINR(ipo.lowerBandPaisa)}–{formatINR(ipo.upperBandPaisa)} · Lot {ipo.lotSize} · {count} applications
                    </div>
                  </div>
                  <span className="badge badge-teal">{formatIpoStatusLabel(ipo.status)}</span>
                </div>
              </div>
            );
          })}
        </div>
      );
    }

    if (primaryTab === "investors") {
      const list = liveInvestors.filter(
        (inv) =>
          !search.trim() ||
          inv.fullName.toLowerCase().includes(search.toLowerCase()) ||
          inv.banks[0].bankName.toLowerCase().includes(search.toLowerCase())
      );
      return (
        <div className="content">
          <input
            className="search-input"
            placeholder={`Search ${liveInvestors.length} investors (A–Z)...`}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <div className="card">
            {list.map((inv) => (
              <div key={inv.id} className="row-item">
                <div className="row-left">
                  <div>
                    <div className="investor-name">{inv.fullName}</div>
                    <div style={{ fontSize: 12, color: "#64748B", marginTop: 2 }}>
                      {inv.entityType.toUpperCase()} · {inv.maskedPan} · {inv.banks[0].bankName} ({inv.banks[0].maskedAccount})
                    </div>
                  </div>
                </div>
                <span className="badge badge-slate">{inv.demats.length} Demat</span>
              </div>
            ))}
          </div>
        </div>
      );
    }

    // Capital tab (global ledger view by bank_transaction_date + auto-settled & refund breakdown)
    const ledger = engine.getLedgerForDisplay().slice(-30).reverse();
    const autoSettledGlobal = allApps
      .map((app) => ({ app, pos: engine.computePosition(app.id, nowIso()) }))
      .filter(({ pos }) => pos.timelineAutoDebitedPaisa > 0 || pos.timelineAutoReleasedPaisa > 0);

    return (
      <div className="content">
        <div className="card">
          <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 6 }}>Capital Reconciliation Breakdown</div>
          <div style={{ fontSize: 12, color: "#64748B", lineHeight: 1.6 }}>
            Bank-verified: <strong>{formatINR(portfolio.totalBankVerifiedDebitedPaisa + portfolio.totalBankVerifiedReleasedPaisa)}</strong>{" "}
            (Deb {formatINR(portfolio.totalBankVerifiedDebitedPaisa)} · Rel {formatINR(portfolio.totalBankVerifiedReleasedPaisa)})
            <br />
            Auto-settled (timeline):{" "}
            <strong>{formatINR(portfolio.totalTimelineAutoDebitedPaisa + portfolio.totalTimelineAutoReleasedPaisa)}</strong>{" "}
            (Deb {formatINR(portfolio.totalTimelineAutoDebitedPaisa)} · Rel {formatINR(portfolio.totalTimelineAutoReleasedPaisa)})
            {portfolio.totalRefundedPaisa > 0 && (
              <>
                <br />
                Bank refunds: <strong>{formatINR(portfolio.totalRefundedPaisa)}</strong>
              </>
            )}
          </div>
        </div>

        {autoSettledGlobal.length > 0 && (
          <div className="card">
            <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 6 }}>
              Auto-settled by IPO Timeline ({autoSettledGlobal.length})
            </div>
            {autoSettledGlobal.map(({ app, pos }) => (
              <div
                key={app.id}
                className="row-item"
                style={{ cursor: "pointer" }}
                onClick={() => openExceptionSheet(app.id)}
              >
                <div className="row-left">
                  <div>
                    <div className="investor-name">{app.snapshot.investorFullName}</div>
                    <div style={{ fontSize: 12, color: "#64748B", marginTop: 2 }}>
                      {app.snapshot.ipoName} · {app.snapshot.bankName}
                    </div>
                  </div>
                </div>
                <div className="row-right">
                  <span className="badge badge-slate">Auto-settled</span>
                  <div style={{ fontSize: 12, fontWeight: 600 }}>
                    {formatINR(pos.timelineAutoDebitedPaisa + pos.timelineAutoReleasedPaisa)}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="card">
          <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 6 }}>Bank &amp; Ledger Events (by bank date)</div>
          {ledger.map((ev) => {
            const app = engine.applications.get(ev.applicationId);
            return (
              <div key={ev.eventId} className="row-item">
                <div className="row-left">
                  <div>
                    <div className="investor-name">{app?.snapshot.investorFullName ?? ev.investorId}</div>
                    <div style={{ fontSize: 12, color: "#64748B", marginTop: 2 }}>
                      {ev.bankTransactionDate} · {ev.type.replace(/_/g, " ")} · {app?.snapshot.ipoName}
                    </div>
                  </div>
                </div>
                <div style={{ fontSize: 13, fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>
                  {ev.amountPaisa > 0 ? formatINR(ev.amountPaisa) : "—"}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  // Bottom sheet for explicit Bank Debit / Bank Release / Flag Delay / Undo Last Bank Entry
  const renderExceptionSheet = () => {
    if (!sheetAppId) return null;
    const app = engine.applications.get(sheetAppId);
    if (!app) return null;
    const pos = engine.computePosition(app.id, nowIso());
    const appEvents = engine.getAuditTrail(app.id);
    const reversedIds = new Set(
      appEvents.filter((e) => e.type === "EVENT_REVERSED" && e.reversesEventId).map((e) => e.reversesEventId!)
    );
    const reversibleBankEvents = appEvents
      .filter(
        (e) =>
          (e.type === "ALLOTMENT_DEBIT_CONFIRMED" ||
            e.type === "RELEASE_CONFIRMED" ||
            e.type === "REFUND_CONFIRMED") &&
          !reversedIds.has(e.eventId)
      )
      .reverse();
    const lastBankEv = reversibleBankEvents[0] ?? null;

    // Refund target: latest active bank debit with refundable balance remaining
    const refundTarget =
      [...reversibleBankEvents].find((e) => {
        if (e.type !== "ALLOTMENT_DEBIT_CONFIRMED") return false;
        const refunded = appEvents
          .filter((r) => r.type === "REFUND_CONFIRMED" && r.refundsDebitEventId === e.eventId && !reversedIds.has(r.eventId))
          .reduce((sum, r) => sum + r.amountPaisa, 0);
        return e.amountPaisa - refunded > 0;
      }) ?? null;
    const refundablePaisa = refundTarget
      ? refundTarget.amountPaisa -
        appEvents
          .filter(
            (r) => r.type === "REFUND_CONFIRMED" && r.refundsDebitEventId === refundTarget.eventId && !reversedIds.has(r.eventId)
          )
          .reduce((sum, r) => sum + r.amountPaisa, 0)
      : 0;

    return (
      <div className="sheet-backdrop" onClick={() => setSheetAppId(null)}>
        <div className="sheet-panel" onClick={(e) => e.stopPropagation()}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
            <div>
              <div style={{ fontSize: 16, fontWeight: 700 }}>{app.snapshot.investorFullName}</div>
              <div style={{ fontSize: 12, color: "#64748B", marginTop: 2 }}>
                {app.snapshot.ipoName} · {app.snapshot.bankName}
              </div>
            </div>
            <span className="badge badge-slate">{formatReconciliationLabel(pos.reconciliationStatus)}</span>
          </div>

          {sheetError && (
            <div
              role="alert"
              style={{
                fontSize: 12,
                color: "#B91C1C",
                background: "#FEF2F2",
                border: "1px solid #FECACA",
                borderRadius: 8,
                padding: "8px 10px",
              }}
            >
              {sheetError}
            </div>
          )}
          <div style={{ fontSize: 12, color: "#334155", background: "#F8FAFC", padding: 10, borderRadius: 10 }}>
            Blocked: <strong>{formatINR(pos.confirmedBlockedPaisa)}</strong> · Expected debit:{" "}
            <strong>{formatINR(pos.expectedDebitPaisa)}</strong> · Expected release:{" "}
            <strong>{formatINR(pos.expectedReleasePaisa)}</strong>
          </div>

          {/* Explicit Debit vs Release Leg Selector (fixes Gemini P0-4!) */}
          <div>
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>1. Choose bank confirmation leg</div>
            <div className="segmented" style={{ width: "100%" }}>
              <button
                className={`seg-btn ${overrideLeg === "debit" ? "active" : ""}`}
                style={{ flex: 1 }}
                onClick={() => {
                  setOverrideLeg("debit");
                  const rem = Math.max(0, pos.expectedDebitPaisa - pos.bankConfirmedDebitedPaisa) || pos.expectedDebitPaisa;
                  setOverrideAmountRs(String(Math.round(rem / 100)));
                }}
              >
                Confirm Bank Debit
              </button>
              <button
                className={`seg-btn ${overrideLeg === "release" ? "active" : ""}`}
                style={{ flex: 1 }}
                onClick={() => {
                  setOverrideLeg("release");
                  const rem = Math.max(0, pos.expectedReleasePaisa - pos.bankConfirmedReleasedPaisa) || pos.expectedReleasePaisa;
                  setOverrideAmountRs(String(Math.round(rem / 100)));
                }}
              >
                Confirm Bank Release
              </button>
            </div>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <label style={{ fontSize: 12, fontWeight: 600 }}>Bank amount (₹ — commas allowed, e.g. 1,35,000)</label>
            <input
              className="search-input"
              value={overrideAmountRs}
              onChange={(e) => setOverrideAmountRs(e.target.value)}
            />
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600, display: "block", marginBottom: 4 }}>Bank date</label>
                <input
                  type="date"
                  className="search-input"
                  value={overrideBankDate}
                  onChange={(e) => setOverrideBankDate(e.target.value)}
                />
              </div>
              <div>
                <label style={{ fontSize: 12, fontWeight: 600, display: "block", marginBottom: 4 }}>Bank SMS / Ref</label>
                <input
                  className="search-input"
                  value={overrideRef}
                  onChange={(e) => setOverrideRef(e.target.value)}
                />
              </div>
            </div>
          </div>

          <button
            className="btn btn-primary"
            disabled={!app.submitted}
            title={app.submitted ? undefined : "Draft application — submit it before recording bank confirmations"}
            onClick={() => {
              const parsedPaisa = parseRupeeInputToPaisa(overrideAmountRs);
              if (parsedPaisa === null || parsedPaisa <= 0) {
                notify("Enter a valid positive rupee amount (e.g. 1,35,000)");
                return;
              }
              try {
                engine.appendCapitalEvent({
                  idempotencyKey: `manual-${overrideLeg}-${app.id}-${Date.now()}`,
                  applicationId: app.id,
                  type: overrideLeg === "debit" ? "ALLOTMENT_DEBIT_CONFIRMED" : "RELEASE_CONFIRMED",
                  amountPaisa: parsedPaisa,
                  bankTransactionDate: overrideBankDate || todayDateStr(),
                  serverReceivedAt: nowIso(),
                  evidenceReference: overrideRef.trim() || `MANUAL-${overrideLeg.toUpperCase()}-${Date.now()}`,
                });
                setSheetAppId(null);
                refresh();
                notify(
                  overrideLeg === "debit"
                    ? `Recorded bank debit ${formatINR(parsedPaisa)}`
                    : `Recorded bank release ${formatINR(parsedPaisa)}`
                );
              } catch (err) {
                setSheetError(err instanceof Error ? err.message : "Validation error");
              }
            }}
          >
            <CheckCircle2 size={15} />{" "}
            {overrideLeg === "debit" ? "Save Bank-Verified Debit" : "Save Bank-Verified Release"}
          </button>

          {/* Flag Delay section with Partial Allotment scope choice */}
          <div style={{ borderTop: "1px solid #F1F5F9", paddingTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
            <label style={{ fontSize: 12, fontWeight: 600 }}>Flag still blocked / bank delay</label>
            {app.allotmentStatus === "partial" && (
              <div className="pill-row">
                <button
                  className={`pill ${flagScope === "release" ? "active" : ""}`}
                  onClick={() => setFlagScope("release")}
                >
                  Excess release only
                </button>
                <button
                  className={`pill ${flagScope === "both" ? "active" : ""}`}
                  onClick={() => setFlagScope("both")}
                >
                  Entire block
                </button>
              </div>
            )}
            <input
              className="search-input"
              value={overrideReason}
              onChange={(e) => setOverrideReason(e.target.value)}
            />
            {!app.submitted ? (
              <div
                role="note"
                style={{
                  fontSize: 12,
                  color: "#92400E",
                  background: "#FFFBEB",
                  border: "1px solid #FDE68A",
                  borderRadius: 8,
                  padding: "8px 10px",
                }}
              >
                This application is still a draft (not submitted). Bank-delay and bank-confirmation actions are
                unavailable until it is marked submitted.
              </div>
            ) : (
            <button
              className="btn"
              style={{ color: "#B45309", borderColor: "#FDE68A", background: "#FFFBEB" }}
              onClick={() => {
                try {
                  engine.appendCapitalEvent({
                    idempotencyKey: `flag-exc-${app.id}-${Date.now()}`,
                    applicationId: app.id,
                    type: "BANK_EXCEPTION_FLAGGED",
                    amountPaisa: 0,
                    bankTransactionDate: overrideBankDate || todayDateStr(),
                    serverReceivedAt: nowIso(),
                    exceptionLeg: app.allotmentStatus === "partial" ? flagScope : "release",
                    exceptionReason: overrideReason,
                  });
                  setSheetError(null);
                  setSheetAppId(null);
                  refresh();
                  notify("Flagged as Still blocked / Bank delay");
                } catch (err) {
                  setSheetError(err instanceof Error ? err.message : "Could not flag bank delay");
                }
              }}
            >
              <AlertTriangle size={15} /> Still blocked / Flag bank delay
            </button>
            )}
            {pos.hasBankException && pos.reconciliationStatus === "BANK_EXCEPTION_FLAGGED" && (
              <button
                className="btn"
                onClick={() => {
                  try {
                    engine.appendCapitalEvent({
                      idempotencyKey: `clear-exc-${app.id}-${engine.capitalEvents.length}`,
                      applicationId: app.id,
                      type: "BANK_EXCEPTION_CLEARED",
                      amountPaisa: 0,
                      bankTransactionDate: todayDateStr(),
                      serverReceivedAt: nowIso(),
                      exceptionLeg: "both",
                      note: "User tapped Clear delay flag",
                    });
                    setSheetAppId(null);
                    refresh();
                    notify("Delay flag cleared — back to timeline auto-settlement where eligible");
                  } catch (err) {
                    setSheetError(err instanceof Error ? err.message : "Could not clear delay flag");
                  }
                }}
              >
                <CheckCircle2 size={15} /> Clear delay flag
              </button>
            )}
          </div>

          {/* Record Bank Refund of an already-debited amount (e.g. over-debit correction) */}
          {refundTarget && refundablePaisa > 0 && (
            <div style={{ borderTop: "1px solid #F1F5F9", paddingTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
              <label style={{ fontSize: 12, fontWeight: 600 }}>
                Record bank refund of debited money (refundable {formatINR(refundablePaisa)})
              </label>
              <input
                className="search-input"
                value={refundAmountRs}
                placeholder="Refund amount in ₹"
                onChange={(e) => setRefundAmountRs(e.target.value)}
              />
              <button
                className="btn"
                onClick={() => {
                  const parsed = parseRupeeInputToPaisa(refundAmountRs);
                  if (parsed === null || parsed <= 0) {
                    notify("Enter a valid positive refund amount");
                    return;
                  }
                  try {
                    engine.appendCapitalEvent({
                      idempotencyKey: `refund-${app.id}-${refundTarget.eventId}-${engine.capitalEvents.length}`,
                      applicationId: app.id,
                      type: "REFUND_CONFIRMED",
                      amountPaisa: parsed,
                      bankTransactionDate: overrideBankDate || todayDateStr(),
                      serverReceivedAt: nowIso(),
                      evidenceReference: `REFUND-${overrideRef.trim() || app.id}-${engine.capitalEvents.length}`,
                      refundsDebitEventId: refundTarget.eventId,
                      note: "User recorded bank refund",
                    });
                    setSheetAppId(null);
                    refresh();
                    notify(`Recorded bank refund ${formatINR(parsed)}`);
                  } catch (err) {
                    setSheetError(err instanceof Error ? err.message : "Refund rejected");
                  }
                }}
              >
                <RotateCcw size={15} /> Record bank refund
              </button>
            </div>
          )}

          {/* Undo / Reverse last bank entry */}
          {lastBankEv && (
            <button
              className="btn"
              style={{ color: "#B91C1C", borderColor: "#FECACA", background: "#FEF2F2" }}
              onClick={() => {
                try {
                  engine.appendCapitalEvent({
                    idempotencyKey: `undo-${lastBankEv.eventId}-${Date.now()}`,
                    applicationId: app.id,
                    type: "EVENT_REVERSED",
                    amountPaisa: 0,
                    bankTransactionDate: todayDateStr(),
                    serverReceivedAt: nowIso(),
                    reversesEventId: lastBankEv.eventId,
                    note: "User tapped Undo / Reverse last bank entry",
                  });
                  setSheetAppId(null);
                  refresh();
                  notify(`Reversed ${lastBankEv.type.replace(/_/g, " ")} (${formatINR(lastBankEv.amountPaisa)})`);
                } catch (err) {
                  setSheetError(err instanceof Error ? err.message : "Could not reverse event");
                }
              }}
            >
              <RotateCcw size={15} /> Undo last bank entry ({formatINR(lastBankEv.amountPaisa)} · {lastBankEv.evidenceReference})
            </button>
          )}

          <button className="btn" onClick={() => setSheetAppId(null)}>
            Close
          </button>
        </div>
      </div>
    );
  };

  // Application Detail Drawer (Allotments tab tap-to-inspect history + timeline)
  const renderDetailDrawer = () => {
    if (!detailAppId) return null;
    const app = engine.applications.get(detailAppId);
    if (!app) return null;
    const history = engine.getAllotmentHistory(app.id);
    const events = engine.getLedgerForDisplay(app.id);
    const tlHistory = engine.timelineHistory.filter((t) => t.ipoId === app.ipoId);

    return (
      <div className="sheet-backdrop" onClick={() => setDetailAppId(null)}>
        <div className="sheet-panel" onClick={(e) => e.stopPropagation()}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <div style={{ fontSize: 16, fontWeight: 700 }}>{app.snapshot.investorFullName}</div>
            <button className="btn btn-sm" onClick={() => setDetailAppId(null)}><X size={14} /></button>
          </div>
          <div style={{ fontSize: 12, color: "#64748B" }}>
            {app.snapshot.ipoName} · {app.category.toUpperCase()} · {app.lots}L ({app.snapshot.sharesApplied} shares) · Rule {app.snapshot.ruleProfileId} v{app.snapshot.ruleProfileVersion}
          </div>

          <div style={{ fontSize: 13, fontWeight: 700, marginTop: 4 }}>Allotment Check History ({history.length})</div>
          {history.length === 0 ? (
            <div style={{ fontSize: 12, color: "#64748B" }}>No registrar checks recorded yet.</div>
          ) : (
            history.map((h) => (
              <div key={h.checkId} style={{ fontSize: 12, padding: "8px 10px", background: "#F8FAFC", borderRadius: 8 }}>
                <strong>{formatAllotmentLabel(h.status)}</strong> · {h.allottedShares} sh · {h.provenance}
                <div style={{ color: "#64748B", marginTop: 2 }}>{h.checkedAt.slice(0, 16).replace("T", " ")} {h.rawNote ? `· ${h.rawNote}` : ""}</div>
              </div>
            ))
          )}

          <div style={{ fontSize: 13, fontWeight: 700, marginTop: 4 }}>Capital Event Timeline ({events.length})</div>
          {events.map((ev) => (
            <div key={ev.eventId} style={{ fontSize: 12, padding: "6px 10px", borderLeft: "3px solid #CBD5E1", background: "#FFFFFF" }}>
              <strong>{ev.type.replace(/_/g, " ")}</strong> {ev.amountPaisa > 0 ? `· ${formatINR(ev.amountPaisa)}` : ""}
              <div style={{ color: "#64748B" }}>Bank date: {ev.bankTransactionDate} · Audit: {ev.serverReceivedAt.slice(0, 16).replace("T", " ")}</div>
            </div>
          ))}

          {tlHistory.length > 0 && (
            <>
              <div style={{ fontSize: 13, fontWeight: 700, marginTop: 4 }}>IPO Timeline Revisions ({tlHistory.length})</div>
              {tlHistory.map((t) => (
                <div key={t.id} style={{ fontSize: 12, padding: "6px 10px", background: "#FFFBEB", borderRadius: 8 }}>
                  Unlock moved to <strong>{t.newUnlockDatetime.slice(0, 16).replace("T", " ")} IST</strong> ({t.reason})
                </div>
              ))}
            </>
          )}
        </div>
      </div>
    );
  };

  // Top-Right Account / Sign-In, Live Multi-Device Sync & Encrypted Backup/Restore Drawer
  const renderAccountDrawer = () => {
    if (!accountDrawerOpen) return null;
    return (
      <div className="drawer-backdrop" onClick={() => setAccountDrawerOpen(false)}>
        <div className="drawer-panel" onClick={(e) => e.stopPropagation()}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <div style={{ fontSize: 16, fontWeight: 700 }}>Account, Sync &amp; Backup</div>
            <button className="btn btn-sm" onClick={() => setAccountDrawerOpen(false)} aria-label="Close">
              <X size={15} />
            </button>
          </div>

          {/* 1. Live Google Sign-In & End-to-End Encrypted Multi-Device Firestore Sync */}
          <div className="card" style={{ padding: 14 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Cloud size={18} color={syncStatus === "synced" ? "#15803D" : syncStatus === "conflict" ? "#DC2626" : "#2563EB"} />
                <div style={{ fontSize: 14, fontWeight: 700 }}>Google Sign-In &amp; Cloud Sync</div>
              </div>
              <span
                className={`badge ${
                  syncStatus === "synced"
                    ? "badge-green"
                    : syncStatus === "conflict" || syncStatus === "error"
                      ? "badge-red"
                      : "badge-amber"
                }`}
              >
                {syncStatus === "signed_out" && "Signed Out"}
                {syncStatus === "locked_needs_passphrase" && "Locked"}
                {syncStatus === "syncing" && "Syncing…"}
                {syncStatus === "synced" && `Synced (rev ${localBaseRevision})`}
                {syncStatus === "pending_offline" && "Pending Offline"}
                {syncStatus === "conflict" && "Sync Conflict"}
                {syncStatus === "error" && "Sync Error"}
              </span>
            </div>

            {!authUser ? (
              <>
                <div style={{ fontSize: 12, color: "#64748B", marginTop: 8, lineHeight: 1.5 }}>
                  Sign in with Google to sync your encrypted vault across phone and laptop. Sensitive data is encrypted
                  client-side with AES-256-GCM before leaving this device.
                </div>
                <button className="btn btn-primary" style={{ width: "100%", marginTop: 10 }} onClick={() => void handleGoogleSignIn()}>
                  <UserCircle2 size={15} /> Sign in with Google
                </button>
              </>
            ) : (
              <>
                <div style={{ fontSize: 12, color: "#334155", marginTop: 8 }}>
                  Signed in as <strong>{authUser.email || authUser.displayName || "Google Account"}</strong>
                </div>
                <label style={{ fontSize: 12, fontWeight: 600, display: "block", marginTop: 10, marginBottom: 4 }}>
                  Vault sync passphrase (min {MIN_PASSPHRASE_LENGTH} chars)
                </label>
                <input
                  type="password"
                  className="search-input"
                  autoComplete="current-password"
                  placeholder="Passphrase to encrypt/decrypt cloud vault"
                  value={syncPassphrase}
                  onChange={(e) => setSyncPassphrase(e.target.value)}
                  style={{ marginBottom: 8 }}
                />

                {syncStatus === "conflict" ? (
                  <div
                    style={{
                      border: "1px solid #FCA5A5",
                      background: "#FEF2F2",
                      borderRadius: 10,
                      padding: 10,
                      marginBottom: 8,
                    }}
                  >
                    <div style={{ fontSize: 12, fontWeight: 700, color: "#991B1B", marginBottom: 6 }}>
                      Two-Device Conflict Detected
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                      <button className="btn btn-sm" onClick={() => void handlePullFromCloud()}>
                        Keep Cloud (rev {cloudVaultDoc?.revision ?? 0})
                      </button>
                      <button className="btn btn-sm btn-primary" onClick={() => void handlePushToCloud(true)}>
                        Keep Local (push rev {Math.max(localBaseRevision, cloudVaultDoc?.revision ?? 0) + 1})
                      </button>
                      <button className="btn btn-sm" onClick={() => void handleExportEncryptedBackup()}>
                        <Download size={13} /> Export Local Backup First (.json)
                      </button>
                    </div>
                  </div>
                ) : (
                  <div style={{ display: "flex", gap: 6 }}>
                    <button className="btn btn-sm btn-primary" style={{ flex: 1 }} onClick={() => void handlePushToCloud(false)}>
                      <Upload size={13} /> Sync Now
                    </button>
                    <button className="btn btn-sm" style={{ flex: 1 }} onClick={() => void handlePullFromCloud()} disabled={!cloudVaultDoc}>
                      <Download size={13} /> Pull Cloud
                    </button>
                  </div>
                )}

                <button className="btn btn-sm" style={{ width: "100%", marginTop: 8 }} onClick={() => void handleGoogleSignOut()}>
                  <LogOut size={13} /> Sign Out
                </button>
              </>
            )}

            {syncMessage && (
              <div style={{ fontSize: 12, color: syncStatus === "conflict" || syncStatus === "error" ? "#B91C1C" : "#475569", marginTop: 8 }}>
                {syncMessage}
              </div>
            )}
          </div>

          {/* 1b. Live NSE IPO Feed & Non-Destructive v1 -> v2 Migration */}
          <div className="card" style={{ padding: 14 }}>
            <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 6 }}>Live IPO Feed &amp; Data Tools</div>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <button className="btn btn-sm" onClick={() => void handleRefreshLiveFeed()}>
                <RefreshCw size={13} /> Refresh Live NSE IPO Feed
              </button>
              {hasV1LocalData && (
                <button className="btn btn-sm btn-primary" onClick={handleMigrateV1Local}>
                  <Database size={13} /> Migrate Existing v1 Data (Non-Destructive)
                </button>
              )}
              {engine.investors.size === 0 && (
                <button className="btn btn-sm" onClick={handleLoadSampleData}>
                  Load Sample Demo Workspace
                </button>
              )}
            </div>
            {feedMessage && <div style={{ fontSize: 12, color: "#475569", marginTop: 8 }}>{feedMessage}</div>}
          </div>

          {/* 2. Encrypted Backup & Restore — real WebCrypto */}
          <div className="card" style={{ padding: 14 }}>
            <div style={{ fontSize: 14, fontWeight: 700, marginBottom: 4 }}>Encrypted Backup &amp; Restore</div>
            <div style={{ fontSize: 12, color: "#64748B", marginBottom: 10, lineHeight: 1.5 }}>
              Real browser encryption: AES-256-GCM with a key derived from your passphrase (PBKDF2-SHA256, random salt
              and IV). Works completely offline — your encrypted backup file stays under your control.
            </div>

            <label style={{ fontSize: 12, fontWeight: 600, display: "block", marginBottom: 4 }}>
              Backup passphrase (min {MIN_PASSPHRASE_LENGTH} characters)
            </label>
            <input
              type="password"
              className="search-input"
              autoComplete="new-password"
              placeholder="Passphrase used to encrypt the backup"
              value={backupPassphrase}
              onChange={(e) => setBackupPassphrase(e.target.value)}
              style={{ marginBottom: 8 }}
            />
            <button className="btn btn-primary" style={{ width: "100%" }} onClick={() => void handleExportEncryptedBackup()}>
              <Download size={15} /> Export Encrypted Backup (.json)
            </button>

            <div style={{ marginTop: 14, borderTop: "1px solid #F1F5F9", paddingTop: 10 }}>
              <label style={{ fontSize: 12, fontWeight: 600, display: "block", marginBottom: 6 }}>
                Restore from Backup (.json)
              </label>
              <input
                type="file"
                accept=".json,application/json"
                style={{ fontSize: 12, width: "100%", marginBottom: 8 }}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  const reader = new FileReader();
                  reader.onload = () => {
                    setRestoreFileText(String(reader.result ?? ""));
                    setRestoreFileName(file.name);
                  };
                  reader.readAsText(file);
                }}
              />
              {restoreFileName && (
                <div style={{ fontSize: 12, color: "#334155", marginBottom: 6 }}>Selected file: {restoreFileName}</div>
              )}
              <textarea
                className="search-input"
                rows={3}
                placeholder="Or paste encrypted backup JSON here..."
                value={restoreJsonText}
                onChange={(e) => setRestoreJsonText(e.target.value)}
                style={{ fontSize: 12, fontFamily: "monospace" }}
              />
              <label style={{ fontSize: 12, fontWeight: 600, display: "block", margin: "8px 0 4px" }}>
                Restore passphrase
              </label>
              <input
                type="password"
                className="search-input"
                autoComplete="off"
                placeholder="Passphrase used when the backup was exported"
                value={restorePassphrase}
                onChange={(e) => setRestorePassphrase(e.target.value)}
              />
              <button
                className="btn btn-sm"
                style={{ width: "100%", marginTop: 6 }}
                disabled={!restoreJsonText.trim() && !restoreFileText.trim()}
                onClick={() => void handleRestoreBackup(restoreJsonText.trim() ? restoreJsonText : restoreFileText)}
              >
                <Upload size={13} /> Restore from Backup
              </button>
              <div style={{ fontSize: 11, color: "#64748B", marginTop: 6 }}>
                Restoring replaces the current prototype data on this device with the decrypted backup.
              </div>
            </div>

            {backupStatusMsg && (
              <div
                style={{
                  marginTop: 10,
                  padding: 10,
                  borderRadius: 8,
                  background: backupStatusError ? "#FEF2F2" : "#F0FDFA",
                  color: backupStatusError ? "#B91C1C" : "#0F766E",
                  fontSize: 12,
                }}
              >
                {backupStatusMsg}
              </div>
            )}
          </div>

          {/* 3. Security & Auto-Lock */}
          <div className="card" style={{ padding: 14 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <div>
                <div style={{ fontSize: 13, fontWeight: 700 }}>5-Minute Auto-Lock</div>
                <div style={{ fontSize: 11, color: "#64748B" }}>Locks screen after 5m inactivity</div>
              </div>
              <input
                type="checkbox"
                checked={autoLockEnabled}
                onChange={(e) => setAutoLockEnabled(e.target.checked)}
                style={{ width: 18, height: 18, accentColor: "#0D9488" }}
              />
            </div>
            <button
              className="btn btn-sm"
              style={{ width: "100%", marginTop: 10 }}
              onClick={() => {
                setAccountDrawerOpen(false);
                setLocked(true);
              }}
            >
              <Lock size={13} /> Lock App Now
            </button>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-title">IPO Tracker</div>
          <div className="brand-sub">Family IPO &amp; Capital Desk</div>
        </div>
        {(
          [
            ["home", "Home", Home],
            ["ipos", "IPOs", Layers],
            ["investors", "Investors", Users],
            ["capital", "Capital", Wallet],
          ] as const
        ).map(([key, label, Icon]) => (
          <button
            key={key}
            className={`nav-btn ${!activeIpoId && primaryTab === key ? "active" : ""}`}
            onClick={() => {
              setActiveIpoId(null);
              setPrimaryTab(key);
              setSearch("");
            }}
          >
            <Icon size={17} /> {label}
          </button>
        ))}
        <div style={{ flex: 1 }} />
        <button className="nav-btn" onClick={() => setAccountDrawerOpen(true)}>
          <Cloud size={16} color="#64748B" /> Backup &amp; Lock
        </button>
        <button className="nav-btn" onClick={() => setLocked(true)}>
          <ShieldCheck size={16} /> Auto-lock (5m)
        </button>
      </aside>

      <main className="main-area">
        {!activeIpoId && (
          <div className="top-bar">
            <div style={{ fontSize: 16, fontWeight: 700, textTransform: "capitalize" }}>{primaryTab}</div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <button
                className="btn btn-sm"
                onClick={() => setAccountDrawerOpen(true)}
                title="Encrypted Backup, Sync Preview & Auto-Lock"
              >
                <Cloud size={14} color="#64748B" />
                <span>Backup</span>
              </button>
              <button
                className="btn btn-sm"
                onClick={() => setAccountDrawerOpen(true)}
                aria-label="Account and Backup"
              >
                <UserCircle2 size={16} />
              </button>
            </div>
          </div>
        )}

        {activeIpoId ? renderIpoWorkspace() : renderPrimary()}
      </main>

      {/* Bottom tab bar on mobile — strictly hidden inside IPO workspace (no double-nav!) */}
      {!activeIpoId && (
        <nav className="bottom-nav">
          {(
            [
              ["home", "Home", Home],
              ["ipos", "IPOs", Building2],
              ["investors", "Investors", Users],
              ["capital", "Capital", Wallet],
            ] as const
          ).map(([key, label, Icon]) => (
            <button
              key={key}
              className="btn btn-sm"
              style={{
                border: "none",
                flexDirection: "column",
                gap: 2,
                color: primaryTab === key ? "#0F172A" : "#64748B",
                background: "transparent",
              }}
              onClick={() => {
                setPrimaryTab(key);
                setSearch("");
              }}
            >
              <Icon size={18} />
              <span style={{ fontSize: 11 }}>{label}</span>
            </button>
          ))}
        </nav>
      )}

      {/* Plan confirmation summary sheet (shows total, selected list & full aggregated error list!) */}
      {summarySheetOpen && activeIpo && (
        <div className="sheet-backdrop" onClick={() => setSummarySheetOpen(false)}>
          <div className="sheet-panel" onClick={(e) => e.stopPropagation()}>
            <div style={{ fontSize: 16, fontWeight: 700 }}>
              Confirm Plan ({selectedIds.size} account{selectedIds.size === 1 ? "" : "s"})
            </div>
            <div style={{ fontSize: 13, color: "#64748B" }}>
              {activeIpo.name} · Category: <strong>{draftCategory.toUpperCase()}</strong>
            </div>

            {selectedIds.size === 0 ? (
              <div style={{ fontSize: 13, color: "#64748B", padding: 12, background: "#F8FAFC", borderRadius: 10 }}>
                No accounts selected yet. Tap checkboxes in Select mode to build your batch plan.
              </div>
            ) : (
              <>
                <div style={{ maxHeight: 180, overflowY: "auto", border: "1px solid #E2E8F0", borderRadius: 10, padding: "4px 10px" }}>
                  {[...selectedIds].map((invId) => {
                    const inv = liveInvestors.find((i) => i.id === invId);
                    if (!inv) return null;
                    const key = `${invId}:${draftCategory}`;
                    const lots = draftLots[key] ?? defaultLotsForCategory(activeIpo, draftCategory);
                    const disc = getDiscountForCategory(activeIpo, draftCategory);
                    const amt = calculateLotAmountPaisa(lots, activeIpo.lotSize, activeIpo.upperBandPaisa, disc);
                    return (
                      <div key={invId} style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", fontSize: 12, borderBottom: "1px solid #F1F5F9" }}>
                        <span>{inv.fullName}</span>
                        <strong>{lots}L · {formatINR(amt)}</strong>
                      </div>
                    );
                  })}
                </div>
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 14, fontWeight: 700 }}>
                  <span>Total Planned Capital</span>
                  <span>
                    {formatINR(
                      [...selectedIds].reduce((sum, invId) => {
                        const key = `${invId}:${draftCategory}`;
                        const lots = draftLots[key] ?? defaultLotsForCategory(activeIpo, draftCategory);
                        const disc = getDiscountForCategory(activeIpo, draftCategory);
                        return sum + calculateLotAmountPaisa(lots, activeIpo.lotSize, activeIpo.upperBandPaisa, disc);
                      }, 0)
                    )}
                  </span>
                </div>
              </>
            )}

            {planErrors.length > 0 && (
              <div style={{ background: "#FEF2F2", border: "1px solid #FECACA", borderRadius: 10, padding: 10 }}>
                <div style={{ fontSize: 12, fontWeight: 700, color: "#B91C1C", marginBottom: 4 }}>
                  Skipped ({planErrors.length}) — plain-English rule check:
                </div>
                {planErrors.map((e, i) => (
                  <div key={i} style={{ fontSize: 12, color: "#991B1B", marginTop: 3 }}>
                    • <strong>{e.investor}:</strong> {e.reason}
                  </div>
                ))}
              </div>
            )}

            <button
              className="btn btn-primary"
              disabled={selectedIds.size === 0}
              onClick={() => {
                let created = 0;
                const errs: Array<{ investor: string; reason: string }> = [];
                const succeededIds = new Set<string>();
                for (const invId of selectedIds) {
                  const inv = liveInvestors.find((i) => i.id === invId);
                  if (!inv) continue;
                  const key = `${invId}:${draftCategory}`;
                  const lots = draftLots[key] ?? defaultLotsForCategory(activeIpo, draftCategory);
                  try {
                    const app = engine.createApplication({
                      ipoId: activeIpo.id,
                      investorId: inv.id,
                      dematId: inv.defaultDematId,
                      bankId: inv.defaultBankId,
                      category: draftCategory,
                      lots,
                      timestamp: nowIso(),
                      submitted: false,
                    });
                    engine.appendCapitalEvent({
                      idempotencyKey: `plan-${app.id}`,
                      applicationId: app.id,
                      type: "PLAN_CONFIRMED",
                      amountPaisa: app.snapshot.appliedAmountPaisa,
                      bankTransactionDate: todayDateStr(),
                      serverReceivedAt: nowIso(),
                    });
                    created++;
                    succeededIds.add(invId);
                  } catch (err) {
                    errs.push({
                      investor: inv.fullName,
                      reason: err instanceof Error ? err.message : "Blocked by rule",
                    });
                  }
                }
                refresh();
                if (errs.length > 0) {
                  setPlanErrors(errs);
                  // Uncheck accounts that were saved so a retry only re-attempts the skipped ones.
                  setSelectedIds((prev) => new Set([...prev].filter((id) => !succeededIds.has(id))));
                  if (created > 0) notify(`Planned ${created} application(s); ${errs.length} skipped`);
                } else {
                  setSummarySheetOpen(false);
                  setSelectMode(false);
                  setSelectedIds(new Set());
                  notify(`Planned ${created} application(s)`);
                }
              }}
            >
              Save Planned Applications
            </button>
            <button className="btn" onClick={() => setSummarySheetOpen(false)}>
              Close
            </button>
          </div>
        </div>
      )}

      {renderExceptionSheet()}
      {renderDetailDrawer()}
      {renderAccountDrawer()}

      {toast && (
        <div
          style={{
            position: "fixed",
            top: 66,
            left: "50%",
            transform: "translateX(-50%)",
            background: "#0F172A",
            color: "#FFFFFF",
            padding: "9px 16px",
            borderRadius: 10,
            fontSize: 13,
            fontWeight: 600,
            zIndex: 70,
            boxShadow: "0 6px 20px rgba(15,23,42,0.22)",
            maxWidth: "90vw",
          }}
        >
          {toast}
        </div>
      )}
    </div>
  );
}
