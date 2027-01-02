import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Building2,
  ClipboardCheck,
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
  Search,
  ShieldCheck,
  Trash2,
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
  recoverV1PansForInvestors,
  V1_BACKUP_PRESERVE_KEY,
  V1_LOCALSTORAGE_KEY,
  type V1Account,
  type V1Database,
} from "./engine/migrate";
import { normalizePan } from "./engine/hash";
import { checkBankAccount, checkDematId, checkPan, cleanPanInput, normaliseBankAccountInput } from "./engine/idFormats";
import {
  bankDisplayMask,
  bankDisplayName,
  dematCountForDisplay,
  dematBrokerDisplayName,
  dematDisplayLabel,
  displayBanks,
  displayDemats,
  duplicatePanMessage,
  finaliseInvestorAccounts,
  effectiveDefaultDematId,
  effectiveDefaultBankId,
  findDuplicateInvestorPan,
  investorMatchesSearch,
  isBlankBankFormRow,
  isBlankDematFormRow,
  isBlankBankMask,
  isBlankDematMask,
  isBlankSavedBank,
  snapshotBankDisplay,
  savedIdDisplay,
  isBlankSavedDemat,
  normaliseBankFormRows,
  normaliseDematFormRows,
  panDisplayText,
  referencedAccountIds,
} from "./engine/investorRows";
import { AllotmentCheckerSheet, type CachedIpoAllotmentResult } from "./components/AllotmentCheckerSheet";
import {
  applyAllotmentPreviewToEngine,
  computeAllotmentCacheFingerprint,
  summarizeAllotmentRows,
} from "./services/allotmentRunner";
import {
  createRememberedPassphraseController,
  hasRememberedPassphraseRecord,
  isIdleAutoLockEnabled,
  isRememberOnDeviceEnabled,
  loadRememberedPassphrase,
  setIdleAutoLockEnabled,
  shouldRunIdleAutoLock,
} from "./services/rememberedPassphrase";
import {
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
  clearOfflineOutbox,
  subscribeAuth,
  subscribeCloudVault,
  type CloudVaultDocument,
  type SyncStatus,
} from "./services/firebaseSync";
import { fetchLiveIpoFeed, mergeLiveFeedIntoEngine, type ProposedTimelineChange } from "./services/ipoFeed";
import {
  buildCleanLocalCache,
  decryptLocalCacheSnapshot,
  getOrCreateLocalVaultKey,
  isLocalDeviceKeyPayload,
  persistLocalMutation,
  planPushRevisions,
  readLocalVaultKey,
  shouldFlushOutboxOnStartup,
  canPersistLocalSnapshot,
  canRunAutomaticFeedRefresh,
  isVaultLockedForEdits,
  isCachePassphraseProtected,
  performVaultLockOrSignOut,

  verifyEncryptedPanPersistence,
  outboxFlushLeavesDirty,
} from "./services/localState";
import { readV1CloudDatabase, V1_CLOUD_BACKUP_PRESERVE_KEY } from "./services/v1CloudImport";
import {
  decryptPublishedResults,
  fetchEncryptedResultsFile,
  loadDeviceResultsPrivateKey,
  publishedEntryMatchesIpo,
} from "./services/allotmentFeed";
import { getFirebaseIdToken } from "./services/firebaseSync";
import type { User } from "firebase/auth";
import { encryptBackup, MIN_PASSPHRASE_LENGTH } from "./engine/backup";
import {
  runAppBackupRestoreFlow,
  runAppCloudPullFlow,
  runAppCloudPushFlow,
  runAppLocalRestoreFlow,
  runAppMigrateV1LocalFlow,
  runAppSaveInvestorPanFlow,
  runAppSaveSinglePanFlow,
  runAppSetVaultPassphraseFlow,
} from "./services/appVaultFlows";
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
  InvestorEntityType,
  IpoRecord,
  LAKH_2,
  LAKH_5,
  Paisa,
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

const MONTHS_SHORT_APP = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatCompactRupees(paisa: Paisa): string {
  const rupees = paisa / 100;
  const whole = Math.abs(rupees - Math.round(rupees)) < 1e-6;
  return (
    "₹" +
    rupees.toLocaleString("en-IN", {
      minimumFractionDigits: whole ? 0 : 2,
      maximumFractionDigits: whole ? 0 : 2,
    })
  );
}

export function formatIpoHeaderMeta(ipo: IpoRecord): string {
  const boardLabel = ipo.board === "sme" ? "SME" : "Mainboard";
  const high = formatCompactRupees(ipo.upperBandPaisa);
  const priceLabel =
    ipo.lowerBandPaisa > 0 && ipo.lowerBandPaisa !== ipo.upperBandPaisa
      ? `${formatCompactRupees(ipo.lowerBandPaisa)}–${high}`
      : high;
  return `${boardLabel} · ${priceLabel} · Lot ${ipo.lotSize}`;
}

function formatShortUnlockDatetime(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(iso.trim());
  if (!m) return `Unlock ${iso}`;
  const monthIdx = Number(m[2]) - 1;
  const day = Number(m[3]);
  const hour24 = Number(m[4]);
  const minute = m[5];
  if (monthIdx < 0 || monthIdx > 11 || !day) return `Unlock ${iso}`;
  const ampm = hour24 >= 12 ? "PM" : "AM";
  const hour12 = hour24 % 12 === 0 ? 12 : hour24 % 12;
  return `Unlock ${day} ${MONTHS_SHORT_APP[monthIdx]}, ${hour12}:${minute} ${ampm}`;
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

  const updateBaseRevision = (rev: number) => {
    localBaseRevisionRef.current = rev;
    setLocalBaseRevision(rev);
  };
  const updateDirty = (dirty: boolean) => {
    localDirtyRef.current = dirty;
    setLocalDirty(dirty);
  };

  /**
   * Pass 3: single commit point after EVERY user mutation.
   * Marks local data dirty immediately and persists the encrypted local snapshot
   * (vault passphrase when unlocked, otherwise this device's local vault key) so a reload
   * never loses edits. baseRevision (last cloud-confirmed revision) is never advanced here.
   */
  const commitLocalMutation = (): Promise<boolean> => {
    // Pass 4 (ChatGPT P0): never replace the saved local vault while the startup restore is still
    // pending or a passphrase-locked local vault is waiting to be unlocked.
    if (
      !canPersistLocalSnapshot({
        restoreState: localRestoreStateRef.current,
        restoreNeeded: localRestoreNeededRef.current,
      })
    ) {
      engine.syncTimelineEstimates(nowIso());
      setTick((t) => t + 1);
      setLocalPersistWarning(
        "Saved data on this device has not been restored yet. Restore it (enter the vault passphrase) before making changes, so the saved copy is not overwritten."
      );
      return Promise.resolve(false);
    }
    engine.syncTimelineEstimates(nowIso());
    setTick((t) => t + 1);
    setHasUserData(true);
    updateDirty(true);
    const snapshot = engine.exportState();
    const pass = syncPassphraseRef.current;
    const usePass = pass.length >= MIN_PASSPHRASE_LENGTH;
    const requirePassphrase = engine.hasSavedPans() || isCachePassphraseProtected();
    if (requirePassphrase && !usePass) {
      setLocalPersistWarning(
        "Vault passphrase required to save changes while encrypted PANs are stored. Unlock with your vault passphrase first."
      );
      return Promise.resolve(false);
    }
    const key = usePass ? pass : getOrCreateLocalVaultKey();
    if (!key) {
      setLocalPersistWarning(
        "Browser storage is unavailable, so edits cannot be saved on this device. Export an encrypted backup before closing."
      );
      return Promise.resolve(false);
    }
    const baseRevision = localBaseRevisionRef.current;
    const stamp = nowIso();
    const resultPromise: Promise<boolean> = persistChainRef.current
      .then(async () => {
        const ok = await persistLocalMutation({
          snapshot,
          passphrase: key,
          deviceKey: !usePass,
          forbidDeviceKeyFallback: requirePassphrase,
          baseRevision,
          deviceId,
          nowIso: stamp,
        });
        setLocalPersistWarning(
          ok ? null : "Local encrypted save failed (browser storage full or unavailable). Export an encrypted backup now."
        );
        return ok;
      })
      .catch(() => {
        setLocalPersistWarning("Local encrypted save failed. Export an encrypted backup now.");
        return false;
      });
    persistChainRef.current = resultPromise.then(() => undefined);
    return resultPromise;
  };

  /**
   * Pass 5 (ChatGPT P1): shared guard for EVERY edit / mutation entry point. Edits are refused while
   * the startup local restore is still pending OR a passphrase-locked local vault is waiting to be
   * unlocked, because any in-memory change made now would be silently replaced when the saved vault
   * is restored (engine.restoreState). Returns true when the caller must stop without mutating.
   */
  const guardVaultLockedForEdits = (): boolean => {
    if (
      !isVaultLockedForEdits({
        restoreState: localRestoreStateRef.current,
        restoreNeeded: localRestoreNeededRef.current,
      })
    ) {
      return false;
    }
    setLocalPersistWarning(
      "Saved data on this device is locked until it is restored. Enter the vault passphrase (or restore an offline backup .json) before making changes."
    );
    return true;
  };

  /** Writes the clean cache only after a cloud write/pull has been confirmed. */
  const persistCleanCache = async (confirmedRevision: number, encryptedPayload: string, checksumSha256: string, updatedAt: string) => {
    await persistChainRef.current;
    saveLocalEncryptedCache(
      buildCleanLocalCache({ confirmedRevision, deviceId, updatedAt, encryptedPayload, checksumSha256 })
    );
  };

  const [primaryTab, setPrimaryTab] = useState<PrimaryTab>("home");
  const [activeIpoId, setActiveIpoId] = useState<string | null>(null);
  const [ipoSubTab, setIpoSubTab] = useState<IpoSubTab>("applications");

  // Explicit 5-minute idle auto-lock preference (defaults OFF when Remember on this device is ON)
  const [locked, setLocked] = useState(false);
  const [autoLockEnabled, setAutoLockEnabled] = useState<boolean>(() => isIdleAutoLockEnabled());
  const updateAutoLockEnabled = (next: boolean) => {
    setAutoLockEnabled(next);
    setIdleAutoLockEnabled(next);
  };
  const [rememberDevice, setRememberDevice] = useState<boolean>(() => isRememberOnDeviceEnabled());
  const rememberDeviceRef = useRef<boolean>(rememberDevice);
  const [hasRememberedKey, setHasRememberedKey] = useState<boolean>(() => hasRememberedPassphraseRecord());
  const [startupUnlocking, setStartupUnlocking] = useState<boolean>(() => Boolean(loadLocalEncryptedCache()));
  // Per-IPO in-memory allotment results cache (cleared on lock, forget, sign-out, backup/cloud restore)
  const [allotmentCacheByIpo, setAllotmentCacheByIpo] = useState<Record<string, CachedIpoAllotmentResult>>({});

  const rememberControllerRef = useRef(
    createRememberedPassphraseController({
      minPassphraseLength: MIN_PASSPHRASE_LENGTH,
      initialEnabled: rememberDeviceRef.current,
      onPreferenceChange: (enabled) => {
        rememberDeviceRef.current = enabled;
        setRememberDevice(enabled);
      },
      onHasRecordChange: (hasRecord) => {
        setHasRememberedKey(hasRecord);
      },
    })
  );

  const updateRememberDevice = (next: boolean) => {
    void rememberControllerRef.current.setPreference(next, syncPassphraseRef.current);
  };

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

  // Pass 3 local persistence: refs mirror sync metadata so async persistence never reads stale state.
  const localBaseRevisionRef = useRef(0);
  const localDirtyRef = useRef(false);
  const syncPassphraseRef = useRef("");
  const persistChainRef = useRef<Promise<void>>(Promise.resolve());
  const localRestoreStateRef = useRef<"pending" | "done">("pending");
  const [localRestoreNeeded, setLocalRestoreNeededState] = useState(false);
  const localRestoreNeededRef = useRef(false);
  const setLocalRestoreNeeded = (needed: boolean) => {
    localRestoreNeededRef.current = needed;
    setLocalRestoreNeededState(needed);
  };
  // Incremented whenever startup local restore finishes, so gated startup work (feed refresh) can run.
  const [localRestoreTick, setLocalRestoreTick] = useState(0);
  const startupFeedStartedRef = useRef(false);
  const [localRestorePassphrase, setLocalRestorePassphrase] = useState("");
  const [localRestoreError, setLocalRestoreError] = useState<string | null>(null);
  const [localPersistWarning, setLocalPersistWarning] = useState<string | null>(null);
  const [proposedTimelineChanges, setProposedTimelineChanges] = useState<ProposedTimelineChange[]>([]);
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

  // ---- Pass 3 production screens ----
  type InvestorForm = {
    id: string | null;
    fullName: string;
    entityType: InvestorEntityType;
    pan: string;
    demats: Array<{ id: string; broker: string; demat: string; maskedDemat: string; savedUnverified?: boolean }>;
    banks: Array<{ id: string; bankName: string; account: string; maskedAccount: string; savedUnverified?: boolean }>;
    shareholderIpos: string[];
    employeeIpos: string[];
    policyholderIpos: string[];
    /** Staged "Remove saved PAN": applied only on Save, discarded on Cancel / close. */
    removeSavedPan?: boolean;
  };
  const [investorForm, setInvestorForm] = useState<InvestorForm | null>(null);
  const [investorFormError, setInvestorFormError] = useState<string | null>(null);
  /** Pass 3 G: bank rows whose atypical account entry the user confirmed (row id -> normalised value). */
  const [bankWarningConfirmed, setBankWarningConfirmed] = useState<Record<string, string>>({});
  const [revealIds, setRevealIds] = useState(false);

  type IpoForm = {
    id: string | null;
    name: string;
    board: "mainboard" | "sme";
    openDate: string;
    closeDate: string;
    allotmentDate: string;
    unlockLocal: string;
    listingDate: string;
    lowerRs: string;
    upperRs: string;
    lotSize: string;
    finalRs: string;
    registrar: string;
    shareholder: boolean;
    employee: boolean;
    policyholder: boolean;
    employeeDiscRs: string;
    shareholderDiscRs: string;
    policyholderDiscRs: string;
  };
  const [ipoForm, setIpoForm] = useState<IpoForm | null>(null);
  const [ipoFormError, setIpoFormError] = useState<string | null>(null);

  const [blockAppId, setBlockAppId] = useState<string | null>(null);
  const [blockRef, setBlockRef] = useState("");
  const [blockDate, setBlockDate] = useState(() => todayDateStr());
  const [blockError, setBlockError] = useState<string | null>(null);

  const [allotmentCheckBusy, setAllotmentCheckBusy] = useState(false);
  const [allotmentCheckMsg, setAllotmentCheckMsg] = useState<string | null>(null);
  const [checkerIpoId, setCheckerIpoId] = useState<string | null>(null);
  const allotmentAbortRef = useRef<AbortController | null>(null);
  const [pendingV1Pans, setPendingV1Pans] = useState<Record<string, string>>({});
  const [investorPassphraseInput, setInvestorPassphraseInput] = useState("");
  const [manualAllotAppId, setManualAllotAppId] = useState<string | null>(null);
  const [manualAllotStatus, setManualAllotStatus] = useState<AllotmentStatus>("allotted");
  const [manualAllotShares, setManualAllotShares] = useState("");
  const [manualAllotError, setManualAllotError] = useState<string | null>(null);
  // Eligibility chips: show only open / quota-enabled / already-selected IPOs unless expanded.
  const [showAllEligibility, setShowAllEligibility] = useState(false);
  // Item 16: a PAN whose 4th letter does not match the Entity type needs one explicit confirmation.
  const [panMismatchConfirmed, setPanMismatchConfirmed] = useState<string | null>(null);
  const [v1CloudPasscode, setV1CloudPasscode] = useState("");
  const [extraQuotas, setExtraQuotas] = useState<Record<string, ApplicationCategory[]>>({});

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
          detail: `${app.snapshot.ipoName} · ${snapshotBankDisplay(app.snapshot.bankName, app.snapshot.maskedBankAccount)} · ${formatINR(pos.pendingEffectivePaisa)} still blocked`,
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
    if (guardVaultLockedForEdits()) return;
    const entry = engine.delayUnlockBy24h(ipoId, nowIso());
    commitLocalMutation();
    notify(`Unlock delayed +24h to ${entry.newUnlockDatetime.slice(0, 16).replace("T", " ")} IST`);
  };

  const handleBulkFlagBankDelay = (ipoId: string) => {
    if (guardVaultLockedForEdits()) return;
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
          exceptionReason: `Bulk bank delay flagged (${snapshotBankDisplay(app.snapshot.bankName, app.snapshot.maskedBankAccount)})`,
        });
        count++;
      } catch (err) {
        failures.push(`${app.snapshot.investorFullName}: ${err instanceof Error ? err.message : "rejected"}`);
      }
    }
    setSelectMode(false);
    setSelectedIds(new Set());
    commitLocalMutation();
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

  // Real decrypt + validate + restore of the encrypted backup
  const handleRestoreBackup = async (raw: string) => {
    const res = await runAppBackupRestoreFlow({
      raw,
      restorePassphrase,
      currentSyncPassphrase: syncPassphraseRef.current,
      minPassphraseLength: MIN_PASSPHRASE_LENGTH,
      engine,
      rememberController: rememberControllerRef.current,
      onClearAllotmentCache: () => setAllotmentCacheByIpo({}),
    });
    if (!res.ok) {
      setBackupStatus(res.error ?? "Restore failed.", true);
      return;
    }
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
    if (localRestoreNeededRef.current || localRestoreStateRef.current !== "done") {
      setLocalRestoreNeeded(false);
      setLocalRestoreError(null);
      setLocalRestorePassphrase("");
      localRestoreStateRef.current = "done";
      setLocalRestoreTick((t) => t + 1);
    }
    if (res.updatedSyncPassphrase) {
      setSyncPassphrase(res.updatedSyncPassphrase);
      syncPassphraseRef.current = res.updatedSyncPassphrase;
    }
    setRestorePassphrase("");
    clearOfflineOutbox();
    void commitLocalMutation();
    setBackupStatus(
      `Decrypted & restored backup: ${engine.applications.size} applications, ${engine.capitalEvents.length} ledger events, ${engine.ipos.size} IPOs.`
    );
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
          // Never let a cloud pull race ahead of restoring the persisted local snapshot.
          if (localRestoreStateRef.current !== "done" || localRestoreNeededRef.current) return;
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
                  // A dirty local snapshot is never auto-replaced by a cloud pull.
                  if (localDirtyRef.current) {
                    setSyncStatus("conflict");
                    setSyncMessage("This device has unsynced local edits. Choose Keep Cloud, Keep Local, or Export Backup First.");
                    return;
                  }
                  engine.restoreState(snap);
                  setAllotmentCacheByIpo({});
                  updateBaseRevision(docData.revision);
                  updateDirty(false);
                  setHasUserData(true);
                  setSyncStatus("synced");
                  setSyncMessage(`Synced from cloud (rev ${docData.revision}).`);
                  void persistCleanCache(docData.revision, docData.encryptedPayload, docData.checksumSha256, docData.updatedAt);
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
  }, [authUser, hasUserData, localBaseRevision, localDirty, syncPassphrase, deviceId, localRestoreNeeded, localRestoreTick]);

  // Auto-flush offline outbox whenever connectivity returns
  useEffect(() => {
    if (!authUser) return;
    // Pass 4: never flush (and never rewrite the local cache) before the saved local vault is restored.
    if (localRestoreStateRef.current !== "done" || localRestoreNeededRef.current) return;
    const onOnline = () => {
      void flushOfflineOutbox(authUser.uid)
        .then((res) => {
          if (res.flushed && res.revision !== undefined) {
            updateBaseRevision(res.revision);
            // Pass 4 (Gemini P0-5): compare payload checksums, not revisions. Offline edits made after
            // the queued item keep the same revision, so a revision comparison would drop them.
            const cached = loadLocalEncryptedCache();
            const stillDirty = outboxFlushLeavesDirty({
              cachedChecksumSha256: cached?.checksumSha256 ?? null,
              flushedChecksumSha256: res.checksumSha256 ?? null,
            });
            updateDirty(stillDirty);
            if (cached && !stillDirty) {
              saveLocalEncryptedCache({ ...cached, revision: res.revision, baseRevision: res.revision, dirty: false });
            } else if (cached && stillDirty) {
              // Keep the newer local payload; only record the newly confirmed cloud base revision.
              saveLocalEncryptedCache({ ...cached, baseRevision: res.revision, dirty: true });
            }
            setSyncStatus(stillDirty ? "pending_offline" : "synced");
            setSyncMessage(
              stillDirty
                ? `Flushed queued offline changes to cloud (rev ${res.revision}). More local edits waiting to sync.`
                : `Flushed offline changes to cloud (rev ${res.revision}).`
            );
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
    // Pass 3: also flush once on startup when the browser is already online.
    const online = typeof navigator === "undefined" ? true : navigator.onLine;
    if (
      shouldFlushOutboxOnStartup({
        signedIn: Boolean(authUser),
        online,
        hasOutbox: Boolean(loadOfflineOutbox()),
      })
    ) {
      onOnline();
    }
    return () => window.removeEventListener("online", onOnline);
  }, [authUser, localRestoreNeeded, localRestoreTick]);

  // Load live NSE IPO feed non-destructively (only after the local vault restore has finished)
  const handleRefreshLiveFeed = async () => {
    if (guardVaultLockedForEdits()) return;
    try {
      const feed = await fetchLiveIpoFeed(import.meta.env.BASE_URL);
      const res = mergeLiveFeedIntoEngine(engine, feed, todayDateStr());
      if (res.proposedTimelineChanges.length > 0) {
        setProposedTimelineChanges((prev) => {
          const byId = new Map(prev.map((c) => [c.ipoId, c]));
          for (const c of res.proposedTimelineChanges) byId.set(c.ipoId, c);
          return [...byId.values()];
        });
      }
      // Pass 4 (Gemini P0-2): a public NSE feed refresh is not a user edit. Never mark the device
      // dirty / hasUserData and never rewrite the local vault because of it (prevents false conflicts
      // on fresh devices and dirty flags on every launch). Feed IPOs are re-merged on every launch;
      // they are persisted together with the next explicit user change.
      refresh();
      setFeedMessage(
        `Live NSE feed synced: +${res.added} new, ${res.updated} updated (${res.skippedVerified} verified kept).${res.generated ? " Updated " + res.generated.slice(0, 10) : ""}`
      );
    } catch (err) {
      setFeedMessage(err instanceof Error ? err.message : "Could not load live NSE feed.");
    }
  };

  // Pass 4 (ChatGPT P0 + Gemini P0-2): the automatic startup feed refresh runs only after the local
  // vault restore has completed, and never while a passphrase-locked vault is awaiting unlock.
  useEffect(() => {
    if (startupFeedStartedRef.current) return;
    if (
      !canRunAutomaticFeedRefresh({
        restoreState: localRestoreStateRef.current,
        restoreNeeded: localRestoreNeededRef.current,
      })
    ) {
      return;
    }
    startupFeedStartedRef.current = true;
    void handleRefreshLiveFeed();
  }, [localRestoreNeeded, localRestoreTick]);

  useEffect(() => {
    // Restore the actual persisted local snapshot (not just metadata) before any cloud sync decision.
    let cancelled = false;
    const cached = loadLocalEncryptedCache();
    if (cached) {
      updateBaseRevision(cached.baseRevision);
      updateDirty(cached.dirty);
      const deviceKey = readLocalVaultKey();
      if (isLocalDeviceKeyPayload(cached.encryptedPayload) && deviceKey) {
        void decryptLocalCacheSnapshot(cached, deviceKey)
          .then(async (snap) => {
            if (cancelled) return;
            engine.restoreState(snap);
            setHasUserData(true);
            localRestoreStateRef.current = "done";
            const remembered = await loadRememberedPassphrase();
            if (!cancelled && remembered && remembered.length >= MIN_PASSPHRASE_LENGTH) {
              setSyncPassphrase(remembered);
              syncPassphraseRef.current = remembered;
              setHasRememberedKey(true);
            }
            setStartupUnlocking(false);
            setLocalRestoreTick((t) => t + 1);
            refresh();
          })
          .catch(() => {
            if (cancelled) return;
            // Stays "pending": the saved vault is unresolved until the user restores it.
            setLocalRestoreNeeded(true);
            setStartupUnlocking(false);
            setLocalRestoreError("Saved data on this device could not be decrypted automatically. Enter your vault passphrase to restore it.");
          });
      } else {
        // Try silent unlock using the non-extractable WebCrypto wrapped passphrase on this device.
        void loadRememberedPassphrase()
          .then(async (remembered) => {
            if (cancelled) return;
            if (remembered && remembered.length >= MIN_PASSPHRASE_LENGTH) {
              try {
                const snap = await decryptLocalCacheSnapshot(cached, remembered);
                if (cancelled) return;
                engine.restoreState(snap);
                setHasUserData(true);
                setSyncPassphrase(remembered);
                syncPassphraseRef.current = remembered;
                setHasRememberedKey(true);
                setLocalRestoreNeeded(false);
                localRestoreStateRef.current = "done";
                setStartupUnlocking(false);
                setLocalRestoreTick((t) => t + 1);
                refresh();
                return;
              } catch {
                await rememberControllerRef.current.forget();
                if (!cancelled) setHasRememberedKey(false);
              }
            }
            if (!cancelled) {
              setLocalRestoreNeeded(true);
              setStartupUnlocking(false);
            }
          })
          .catch(() => {
            if (!cancelled) {
              setLocalRestoreNeeded(true);
              setStartupUnlocking(false);
            }
          });
      }
    } else {
      localRestoreStateRef.current = "done";
      setStartupUnlocking(false);
      void loadRememberedPassphrase().then((remembered) => {
        if (!cancelled && remembered && remembered.length >= MIN_PASSPHRASE_LENGTH) {
          setSyncPassphrase(remembered);
          syncPassphraseRef.current = remembered;
          setHasRememberedKey(true);
        }
      });
      setLocalRestoreTick((t) => t + 1);
    }
    return () => {
      cancelled = true;
    };
  }, []);


  // Conflict-card export uses the ACTIVE vault passphrase (syncPassphrase), never the separate backup field.
  const handleExportConflictBackup = async () => {
    const pass = syncPassphraseRef.current || syncPassphrase;
    if (pass.length < MIN_PASSPHRASE_LENGTH) {
      setSyncMessage(`Enter your vault sync passphrase (min ${MIN_PASSPHRASE_LENGTH} chars) above, then export the local backup.`);
      return;
    }
    try {
      const envelope = await encryptBackup(engine.exportState(), pass, nowIso());
      const blob = new Blob([JSON.stringify(envelope, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `ipo-tracker-conflict-local-backup-${todayDateStr()}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setSyncMessage("Local backup exported with your vault passphrase. Nothing was overwritten.");
    } catch (err) {
      setSyncMessage(err instanceof Error ? err.message : "Backup export failed.");
    }
  };

  const handleRestoreLocalCache = async () => {
    const cached = loadLocalEncryptedCache();
    if (!cached) {
      setLocalRestoreNeeded(false);
      localRestoreStateRef.current = "done";
      setLocalRestoreTick((t) => t + 1);
      return;
    }
    const res = await runAppLocalRestoreFlow({
      cached,
      passphrase: localRestorePassphrase,
      currentSyncPassphrase: syncPassphraseRef.current,
      minPassphraseLength: MIN_PASSPHRASE_LENGTH,
      engine,
      rememberController: rememberControllerRef.current,
      onClearAllotmentCache: () => setAllotmentCacheByIpo({}),
    });
    if (!res.ok) {
      setLocalRestoreError(
        res.error ?? "Could not decrypt the saved data on this device. Check the vault passphrase."
      );
      return;
    }
    updateBaseRevision(cached.baseRevision);
    updateDirty(cached.dirty);
    setHasUserData(true);
    setLocalRestoreNeeded(false);
    setLocalRestoreError(null);
    localRestoreStateRef.current = "done";
    if (res.promotedSyncPassphrase) {
      setSyncPassphrase(res.promotedSyncPassphrase);
      syncPassphraseRef.current = res.promotedSyncPassphrase;
    }
    setLocalRestorePassphrase("");
    setLocalRestoreTick((t) => t + 1);
    refresh();
    notify(`Restored saved data from this device: ${engine.applications.size} applications, ${engine.investors.size} investors.`);
  };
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

  /**
   * Gemini Guardrail #1 + ChatGPT Q1:
   * Immediately aborts any active allotment check, clears in-memory PANs/passphrase, and when
   * saved PANs or a passphrase-protected local cache exist, wipes in-memory engine state and
   * engages the blocking .vault-gate so unlocking cryptographically re-decrypts from disk.
   */
  const lockVaultAndWipeMemory = (reason: "autolock" | "signout", clearRemembered = false) => {
    setAllotmentCacheByIpo({});
    if (clearRemembered || reason === "signout") {
      void rememberControllerRef.current.forget();
    }
    return performVaultLockOrSignOut(reason, {
      abortActiveRun: () => {
        if (allotmentAbortRef.current) {
          allotmentAbortRef.current.abort();
          allotmentAbortRef.current = null;
        }
      },
      closeChecker: () => setCheckerIpoId(null),
      clearPendingV1Pans: () => setPendingV1Pans({}),
      clearInvestorForm: () => {
        setInvestorForm(null);
        setInvestorFormError(null);
      },
      clearInvestorPassphraseInput: () => setInvestorPassphraseInput(""),
      clearSyncPassphrase: () => {
        setSyncPassphrase("");
        syncPassphraseRef.current = "";
      },
      clearLocalRestorePassphrase: () => setLocalRestorePassphrase(""),
      clearBackupPassphrase: () => setBackupPassphrase(""),
      clearRestorePassphrase: () => setRestorePassphrase(""),
      clearV1CloudPasscode: () => setV1CloudPasscode(""),
      hideRevealedIds: () => setRevealIds(false),
      hasSavedPans: () => engine.hasSavedPans(),
      wipeEngineAndPanVault: () => {
        engine.clearPanVault();
        engine.restoreState(new CapitalLedgerEngine().exportState());
      },
      engageVaultGate: () => {
        setLocalRestoreNeeded(true);
        setTick((t) => t + 1);
      },
      setAppLocked: () => setLocked(true),
    });
  };

  const handleGoogleSignOut = async () => {
    try {
      await signOutFromGoogle();
      const gated = lockVaultAndWipeMemory("signout", true);
      setSyncPassphrase("");
      syncPassphraseRef.current = "";
      setSyncStatus("signed_out");
      setSyncMessage(
        gated
          ? "Signed out cleanly. Vault locked — enter your vault passphrase to unlock saved PANs."
          : "Signed out cleanly."
      );
    } catch (err) {
      setSyncMessage(err instanceof Error ? err.message : "Sign-out failed.");
    }
  };

  const handlePushToCloud = async (forceOverride = false) => {
    if (guardVaultLockedForEdits()) return;
    if (!authUser) return;
    if (syncPassphrase.length < MIN_PASSPHRASE_LENGTH) {
      setSyncMessage(`Enter a vault passphrase (min ${MIN_PASSPHRASE_LENGTH} chars) to encrypt before syncing.`);
      return;
    }
    const plan = planPushRevisions({
      forceOverride,
      localBaseRevision: localBaseRevisionRef.current,
      cloudRevision: cloudVaultDoc?.revision ?? null,
      cloudExists: Boolean(cloudVaultDoc),
    });
    const nextRev = plan.nextRevision;
    // Normal pushes ALWAYS use the local base revision as the CAS expectation.
    const expectedBaseRevision = plan.expectedBaseRevision;
    if (!plan.allowed) {
      setSyncStatus("conflict");
      setSyncMessage(plan.reason ?? "Cloud revision differs from this device. Resolve by choosing Keep Cloud or Keep Local.");
      return;
    }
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
    if (!forceOverride && preDecision === "CONFLICT") {
      setSyncStatus("conflict");
      setSyncMessage("Conflict detected — resolve by choosing Keep Cloud or Keep Local.");
      return;
    }
    setSyncStatus("syncing");
    updateDirty(true);
    const pushRes = await runAppCloudPushFlow({
      uid: authUser.uid,
      engine,
      passphrase: syncPassphrase,
      nextRevision: nextRev,
      expectedBaseRevision,
      currentBaseRevision: localBaseRevisionRef.current,
      deviceId,
      nowIso: nowIso(),
      isOnline: typeof navigator === "undefined" ? true : navigator.onLine,
      awaitPendingLocalPersist: () => persistChainRef.current,
      saveLocalCacheFn: saveLocalEncryptedCache,
      saveOfflineOutboxFn: saveOfflineOutbox,
      pushCloudVaultFn: pushCloudVault,
      rememberController: rememberControllerRef.current,
    });
    if (!pushRes.ok) {
      setSyncStatus(pushRes.conflict ? "conflict" : "error");
      setSyncMessage(pushRes.error ?? "Cloud sync push failed.");
      return;
    }
    if (pushRes.mode === "pending_offline" && pushRes.vaultDoc) {
      setSyncStatus("pending_offline");
      setSyncMessage(
        `Offline: encrypted rev ${pushRes.vaultDoc.revision} queued and will sync automatically when back online.` +
          (pushRes.cacheSaved ? "" : " Note: the local encrypted cache could not be saved (storage full or unavailable).")
      );
      return;
    }
    if (pushRes.vaultDoc) {
      updateBaseRevision(pushRes.vaultDoc.revision);
      updateDirty(false);
      if (forceOverride) clearOfflineOutbox();
      setHasUserData(true);
      setSyncStatus("synced");
      setSyncMessage(
        `Encrypted & synced to cloud (rev ${pushRes.vaultDoc.revision}).` +
          (pushRes.cacheSaved ? "" : " Note: the local encrypted cache could not be saved (browser storage full or unavailable); export a backup file.")
      );
    }
  };

  const handlePullFromCloud = async () => {
    if (guardVaultLockedForEdits()) return;
    if (!cloudVaultDoc) {
      setSyncMessage("No cloud vault exists yet for this account.");
      return;
    }
    if (syncPassphrase.length < MIN_PASSPHRASE_LENGTH) {
      setSyncMessage(`Enter your vault passphrase (min ${MIN_PASSPHRASE_LENGTH} chars) to decrypt cloud data.`);
      return;
    }
    setSyncStatus("syncing");
    const pullRes = await runAppCloudPullFlow({
      cloudVaultDoc,
      passphrase: syncPassphrase,
      minPassphraseLength: MIN_PASSPHRASE_LENGTH,
      engine,
      rememberController: rememberControllerRef.current,
      onClearAllotmentCache: () => setAllotmentCacheByIpo({}),
      persistCleanCacheFn: persistCleanCache,
    });
    if (!pullRes.ok) {
      setSyncStatus("locked_needs_passphrase");
      setSyncMessage(pullRes.error ?? "Decryption failed — check passphrase.");
      return;
    }
    const reset = getPostRestoreUiReset();
    setActiveIpoId(reset.activeIpoId);
    setSheetAppId(reset.sheetAppId);
    setDetailAppId(reset.detailAppId);
    setBulkDelayError(reset.bulkDelayError);
    setSelectedIds(reset.selectedIds);
    setSelectMode(reset.selectMode);
    setSummarySheetOpen(reset.summarySheetOpen);
    setPlanErrors(reset.planErrors);
    updateBaseRevision(cloudVaultDoc.revision);
    updateDirty(false);
    setHasUserData(true);
    clearOfflineOutbox();
    localRestoreStateRef.current = "done";
    setLocalRestoreNeeded(false);
    setSyncStatus("synced");
    setSyncMessage(`Pulled & decrypted cloud vault (rev ${cloudVaultDoc.revision}).`);
    refresh();
  };

  const handleMigrateV1Local = () => {
    if (guardVaultLockedForEdits()) return;
    const raw = localStorage.getItem(V1_LOCALSTORAGE_KEY);
    const mig = runAppMigrateV1LocalFlow({
      rawV1: raw,
      nowIso: nowIso(),
      currentSyncPassphrase: syncPassphraseRef.current,
      minPassphraseLength: MIN_PASSPHRASE_LENGTH,
      engine,
      preserveRawV1: (preserved) => {
        try {
          localStorage.setItem(V1_BACKUP_PRESERVE_KEY, preserved);
        } catch {
          throw new Error(
            "Migration stopped: the original v1 backup could not be preserved on this device (browser storage full or unavailable). Nothing was changed. Export your v1 data manually, free some storage, and try again."
          );
        }
      },
      onClearAllotmentCache: () => setAllotmentCacheByIpo({}),
    });
    if (!mig.ok || !mig.migrationResult) {
      setBackupStatus(mig.error ?? "v1 migration failed.", true);
      return;
    }
    if (mig.pendingV1Pans) {
      setPendingV1Pans(mig.pendingV1Pans);
    }
    const res = mig.migrationResult;
    const pansSavedNow = mig.pansSavedNow ?? 0;
    const recoveredCount = Object.keys(res.recoveredPans).length;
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
    commitLocalMutation();
    const panNote =
      pansSavedNow > 0
        ? ` Saved ${pansSavedNow} PAN(s) encrypted in vault (${res.panSummary.missing} missing, ${res.panSummary.invalid} invalid).`
        : recoveredCount > 0
        ? ` ${recoveredCount} PAN(s) ready — set a vault passphrase and tap "Recover saved PANs from v1" to store them encrypted.`
        : "";
    setBackupStatus(
      `Migrated v1 -> v2: ${res.summary.investorsMigrated} investors, ${res.summary.iposMigrated} IPOs, ${res.summary.applicationsMigrated} apps.${panNote} Original v1 backup preserved safely.`
    );
  };

  const handleLoadSampleData = () => {
    if (guardVaultLockedForEdits()) return;
    const demo = createSeededEngine();
    demo.syncTimelineEstimates(nowIso());
    engine.restoreState(demo.exportState());
    setAllotmentCacheByIpo({});
    setHasUserData(true);
    commitLocalMutation();
    setBackupStatus("Loaded fictional sample workspace for exploration.");
  };

  useEffect(() => {
    if (
      !shouldRunIdleAutoLock({
        autoLockEnabled,
        locked,
        rememberedActive: rememberDevice && hasRememberedKey,
      })
    ) {
      return;
    }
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
      if (Date.now() - readLast() >= AUTO_LOCK_MS) {
        lockVaultAndWipeMemory("autolock");
      }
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
  }, [autoLockEnabled, locked, rememberDevice, hasRememberedKey]);

  if (startupUnlocking && !localRestoreNeeded) {
    return (
      <div className="vault-unlock-splash" role="status" aria-live="polite" style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
        <div className="card" style={{ maxWidth: 340, width: "100%", textAlign: "center", padding: 28 }}>
          <Lock size={28} color="#0F766E" style={{ marginBottom: 10 }} />
          <div style={{ fontSize: 16, fontWeight: 700, color: "#0F172A" }}>Unlocking…</div>
          <div style={{ fontSize: 12, color: "#64748B", marginTop: 4 }}>
            Decrypting your saved vault on this device
          </div>
        </div>
      </div>
    );
  }

  if (locked) {
    return (
      <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
        <div className="card" style={{ maxWidth: 380, width: "100%", textAlign: "center", padding: 28 }}>
          <Lock size={32} color="#0F172A" style={{ marginBottom: 12 }} />
          <div style={{ fontSize: 18, fontWeight: 700 }}>Session Auto-Locked</div>
          <div style={{ fontSize: 13, color: "#64748B", marginTop: 6, marginBottom: 18 }}>
            Auto-lock triggers after 5 minutes of inactivity. Your data stays encrypted on this device.
          </div>
          <button className="btn btn-primary" style={{ width: "100%" }} onClick={() => {
              lastActivityRef.current = Date.now();
              try {
                localStorage.setItem("ipo-tracker-v2-last-activity", String(Date.now()));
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

  // Pass 5 (ChatGPT P1): while a passphrase-locked local vault is waiting to be unlocked, show ONLY a
  // blocking unlock / restore gate. The normal screens (and every edit path) stay unreachable until
  // the vault is unlocked with its passphrase or replaced by a valid offline backup restore.
  if (localRestoreNeeded) {
    return (
      <div className="vault-gate" role="dialog" aria-modal="true" aria-labelledby="vault-gate-title">
        <div className="vault-gate-panel">
          <div className="card form-stack">
            <div style={{ textAlign: "center" }}>
              <Lock size={32} color="#0F172A" style={{ marginBottom: 8 }} />
              <div id="vault-gate-title" style={{ fontSize: 18, fontWeight: 700 }}>Saved data on this device is locked</div>
              <div style={{ fontSize: 13, color: "#64748B", marginTop: 6 }}>
                This device has an encrypted local copy. Enter the vault passphrase to unlock it. Editing is disabled until the saved data is restored, so nothing saved here can be overwritten.
              </div>
            </div>
            <label className="field-label" htmlFor="vault-gate-passphrase">Vault passphrase</label>
            <input
              id="vault-gate-passphrase"
              type="password"
              className="search-input"
              autoComplete="off"
              value={localRestorePassphrase}
              onChange={(e) => setLocalRestorePassphrase(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleRestoreLocalCache();
              }}
              placeholder="Vault passphrase"
            />
            <label className="check-line" style={{ fontSize: 13, color: "#334155", cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={rememberDevice}
                onChange={(e) => updateRememberDevice(e.target.checked)}
                style={{ width: 16, height: 16, accentColor: "#0D9488" }}
              />
              Remember on this device
            </label>
            {localRestoreError && <div className="inline-error" role="alert">{localRestoreError}</div>}
            <button className="btn btn-primary" onClick={() => void handleRestoreLocalCache()}>
              <Unlock size={15} /> Unlock &amp; restore saved data
            </button>
            {localPersistWarning && <div className="inline-error" role="alert">{localPersistWarning}</div>}
          </div>

          <div className="card form-stack">
            <div style={{ fontSize: 14, fontWeight: 700 }}>Forgot the passphrase? Restore an offline backup (.json)</div>
            <div style={{ fontSize: 12, color: "#64748B", lineHeight: 1.5 }}>
              A valid encrypted backup replaces the locked copy on this device with the backup contents.
            </div>
            <input
              type="file"
              accept=".json,application/json"
              aria-label="Choose backup .json file"
              style={{ fontSize: 12, width: "100%" }}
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
              <div style={{ fontSize: 12, color: "#334155" }}>Selected file: {restoreFileName}</div>
            )}
            <textarea
              className="search-input"
              rows={3}
              placeholder="Or paste encrypted backup JSON here..."
              value={restoreJsonText}
              onChange={(e) => setRestoreJsonText(e.target.value)}
              style={{ fontSize: 12, fontFamily: "monospace" }}
            />
            <label className="field-label" htmlFor="vault-gate-backup-passphrase">Backup passphrase</label>
            <input
              id="vault-gate-backup-passphrase"
              type="password"
              className="search-input"
              autoComplete="off"
              placeholder="Backup export passphrase"
              value={restorePassphrase}
              onChange={(e) => setRestorePassphrase(e.target.value)}
            />
            <button
              className="btn"
              disabled={!restoreJsonText.trim() && !restoreFileText.trim()}
              onClick={() => void handleRestoreBackup(restoreJsonText.trim() ? restoreJsonText : restoreFileText)}
            >
              <Upload size={13} /> Restore from Backup
            </button>
            {backupStatusMsg && (
              <div
                role={backupStatusError ? "alert" : "status"}
                style={{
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
        investorMatchesSearch(inv, search);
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
            ...(activeIpo.quotas.shareholder.enabled || (extraQuotas[activeIpo.id] ?? []).includes("shareholder") ? (["shareholder"] as ApplicationCategory[]) : []),
            ...(activeIpo.quotas.employee.enabled || (extraQuotas[activeIpo.id] ?? []).includes("employee") ? (["employee"] as ApplicationCategory[]) : []),
            ...(activeIpo.quotas.policyholder.enabled || (extraQuotas[activeIpo.id] ?? []).includes("policyholder") ? (["policyholder"] as ApplicationCategory[]) : []),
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
                {formatIpoHeaderMeta(activeIpo)}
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
          {(() => {
            const rawCachedCheck = allotmentCacheByIpo[activeIpo.id];
            const activeFingerprint = computeAllotmentCacheFingerprint({
              ipo: activeIpo,
              investors: [...engine.investors.values()],
              applications: allApps,
              panVault: engine.panVault,
            });
            const cachedCheck =
              rawCachedCheck && rawCachedCheck.fingerprint === activeFingerprint
                ? rawCachedCheck
                : null;
            const savedPanCount = engine.getSavedPanCount();
            let subtitle = "Check allotment status for your PANs";
            if (cachedCheck && cachedCheck.previewRows.length > 0) {
              const c = summarizeAllotmentRows(cachedCheck.previewRows);
              const parts: string[] = [`${c.allotted} allotted`, `${c.notAllotted} not allotted`];
              if (c.verification > 0) parts.push(`${c.verification} verify`);
              if (c.error > 0) parts.push(`${c.error} failed`);
              if (c.didNotApply > 0) parts.push(`${c.didNotApply} not applied`);
              subtitle = parts.join(", ");
            } else {
              const ipoAppsForCard = allApps.filter((a) => a.ipoId === activeIpo.id);
              let allottedN = 0;
              let notAllottedN = 0;
              let verifyN = 0;
              const appliedInvIds = new Set<string>();
              for (const a of ipoAppsForCard) {
                appliedInvIds.add(a.investorId);
                if (a.allotmentStatus === "allotted" || a.allotmentStatus === "partial") allottedN++;
                else if (a.allotmentStatus === "not_allotted") notAllottedN++;
                else if (a.allotmentStatus === "verification_required") verifyN++;
              }
              const totalKnown = allottedN + notAllottedN + verifyN;
              if (totalKnown > 0) {
                const parts: string[] = [`${allottedN} allotted`, `${notAllottedN} not allotted`];
                const poolCount = savedPanCount > 0 ? savedPanCount : engine.investors.size;
                const notAppliedN = Math.max(0, poolCount - appliedInvIds.size);
                if (verifyN > 0) parts.push(`${verifyN} verify`);
                if (notAppliedN > 0) parts.push(`${notAppliedN} not applied`);
                subtitle = parts.join(", ");
              } else if (savedPanCount > 0) {
                subtitle = `Check all ${savedPanCount} saved PANs in one tap`;
              }
            }
            return (
              <button
                type="button"
                className="allotment-action-card check-allotment-cta"
                onClick={() => setCheckerIpoId(activeIpo.id)}
              >
                <span className="allotment-action-icon" aria-hidden="true">
                  <ClipboardCheck size={19} color="#0F766E" />
                </span>
                <span className="allotment-action-text">
                  <span className="allotment-action-title">Allotment</span>
                  <span className="allotment-action-sub">{subtitle}</span>
                </span>
                <ArrowRight size={17} color="#64748B" className="allotment-action-arrow" aria-hidden="true" />
              </button>
            );
          })()}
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
                {formatShortUnlockDatetime(activeIpo.asbaUnlockDatetime)}
              </span>
              <span className={`badge ${activeIpo.timelineStatus === "verified" ? "badge-green" : "badge-amber"}`}>
                Timeline {activeIpo.timelineStatus}
                {activeIpo.timelineStatus !== "verified" ? " · auto-settle paused" : ""}
              </span>
              {activeIpo.timelineStatus !== "verified" && (
                <button
                  className="btn btn-sm"
                  onClick={() => {
                    if (guardVaultLockedForEdits()) return;
                    engine.verifyIpoTimeline({
                      ipoId: activeIpo.id,
                      verifiedAt: nowIso(),
                      source: "User confirmed revised timeline",
                    });
                    commitLocalMutation();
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
                {activeIpo.board === "mainboard" && (
                  <div className="pill-row">
                    {(["shareholder", "employee", "policyholder"] as ApplicationCategory[]).map((q) => {
                      const on = (extraQuotas[activeIpo.id] ?? []).includes(q) || (q === "shareholder" ? activeIpo.quotas.shareholder.enabled : q === "employee" ? activeIpo.quotas.employee.enabled : activeIpo.quotas.policyholder.enabled);
                      return (
                        <button key={q} className={`pill ${on ? "active" : ""}`} aria-pressed={on} onClick={() => {
                          if (guardVaultLockedForEdits()) return;
                          // Pass 4: quotas toggle both ON and OFF.
                          const quotaKey = q as "shareholder" | "employee" | "policyholder";
                          const ipo = engine.ipos.get(activeIpo.id);
                          if (on) {
                            setExtraQuotas((prev) => {
                              const cur = prev[activeIpo.id] ?? [];
                              return { ...prev, [activeIpo.id]: cur.filter((x) => x !== q) };
                            });
                            if (ipo && ipo.quotas[quotaKey].enabled) {
                              ipo.quotas[quotaKey].enabled = false;
                              commitLocalMutation();
                            }
                            if (draftCategory === q) setDraftCategory("retail");
                          } else {
                            setExtraQuotas((prev) => {
                              const cur = prev[activeIpo.id] ?? [];
                              return { ...prev, [activeIpo.id]: cur.includes(q) ? cur : [...cur, q] };
                            });
                            if (ipo && !ipo.quotas[quotaKey].enabled) {
                              ipo.quotas[quotaKey].enabled = true;
                              commitLocalMutation();
                            }
                            setDraftCategory(q);
                          }
                        }}>
                          {q[0]!.toUpperCase() + q.slice(1)} quota
                        </button>
                      );
                    })}
                  </div>
                )}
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
                            {displayBanks(inv)[0] ? bankDisplayName(displayBanks(inv)[0]!) : "No bank saved"} · {displayDemats(inv)[0] ? dematBrokerDisplayName(displayDemats(inv)[0]!) : "No Demat saved"} · {panDisplayText(inv.maskedPan)}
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
              <div className="card form-stack">
                <div style={{ fontSize: 13, fontWeight: 700 }}>Check allotments</div>
                <div style={{ fontSize: 12, color: "#64748B" }}>
                  Check all saved PANs in one tap with live progress, preview, and explicit Apply. Full PANs stay encrypted inside your passphrase-protected vault.
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <button className="btn btn-sm btn-primary" onClick={() => setCheckerIpoId(activeIpo.id)}>
                    <Search size={13} /> Open One-Tap Allotment Checker
                  </button>
                  <button className="btn btn-sm" disabled={allotmentCheckBusy} onClick={() => void importPublishedAllotments(activeIpo.id)}>
                    Import published results
                  </button>
                </div>
                {allotmentCheckMsg && <div style={{ fontSize: 12, color: "#334155" }}>{allotmentCheckMsg}</div>}
              </div>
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
                            {app.category.toUpperCase()} · Applied {app.lots}L ({app.snapshot.sharesApplied} sh) · {snapshotBankDisplay(app.snapshot.bankName, app.snapshot.maskedBankAccount)}
                          </div>
                        </div>
                      </div>
                      <div className="row-right">
                        <button className="btn btn-sm" onClick={(e) => { e.stopPropagation(); openManualAllotment(app.id); }}>Manual</button>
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
                      {snapshotBankDisplay(bName, ipoPositions.find(({ app }) => app.snapshot.bankName === bName)?.app.snapshot.maskedBankAccount)} ({cnt})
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
                            {snapshotBankDisplay(app.snapshot.bankName, app.snapshot.maskedBankAccount)} · {pos.exceptionReason ?? formatReconciliationLabel(pos.reconciliationStatus)}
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
                            {snapshotBankDisplay(app.snapshot.bankName, app.snapshot.maskedBankAccount)} · Est. debit {formatINR(pos.expectedDebitPaisa)} · Bank pending
                          </div>
                        </div>
                      </div>
                      <div className="row-right">
                        <span className="badge badge-slate">{formatReconciliationLabel(pos.reconciliationStatus)}</span>
                        <div style={{ fontSize: 12, fontWeight: 600 }}>
                          {formatINR(pos.pendingEffectivePaisa || pos.confirmedBlockedPaisa)}
                        </div>
                        {!selectMode && (
                          <div style={{ display: "flex", gap: 4, flexWrap: "wrap", justifyContent: "flex-end" }}>
                            {!app.submitted && (
                              <button className="btn btn-sm" onClick={(e) => { e.stopPropagation(); if (guardVaultLockedForEdits()) return; try { engine.submitApplication(app.id, nowIso()); commitLocalMutation(); notify("Application submitted"); } catch (err) { notify(err instanceof Error ? err.message : "Submit failed"); } }}>Mark submitted</button>
                            )}
                            {pos.confirmedBlockedPaisa === 0 && app.allotmentStatus === "not_checked" && (
                              <button className="btn btn-sm btn-primary" onClick={(e) => { e.stopPropagation(); setBlockAppId(app.id); setBlockRef(""); setBlockDate(todayDateStr()); setBlockError(null); }}>Confirm bank block</button>
                            )}
                          </div>
                        )}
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
                            {snapshotBankDisplay(app.snapshot.bankName, app.snapshot.maskedBankAccount)} · {formatAllotmentLabel(app.allotmentStatus)}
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
                            {snapshotBankDisplay(app.snapshot.bankName, app.snapshot.maskedBankAccount)} · {formatReconciliationLabel(pos.reconciliationStatus)}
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
                      {ipo.board.toUpperCase()} · Upper {formatINR(ipo.upperBandPaisa)} · Lot {ipo.lotSize} · Unlock <span className="nowrap">{ipo.asbaUnlockDatetime.slice(0, 10)}</span>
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
          <div style={{ display: "flex", gap: 8 }}>
            <button className="btn btn-primary" onClick={() => openIpoForm(null)}>Add IPO</button>
          </div>
          {ipos.map((ipo) => {
            const count = allApps.filter((a) => a.ipoId === ipo.id).length;
            return (
              <div key={ipo.id} className="card" style={{ cursor: "pointer" }} onClick={() => openIpoWorkspace(ipo.id)}>
                <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 6 }}>
                  <button className="btn btn-sm" onClick={(e) => { e.stopPropagation(); openIpoForm(ipo.id); }}>Edit terms</button>
                </div>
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
          investorMatchesSearch(inv, search)
      );
      return (
        <div className="content">
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button className="btn btn-primary" onClick={() => openInvestorForm(null)}>Add investor / entity</button>
            <button className="btn" onClick={() => setRevealIds((v) => !v)}>{revealIds ? "Mask IDs" : "Show masked IDs"}</button>
          </div>
          <input
            className="search-input"
            placeholder={`Search ${liveInvestors.length} investors (A–Z)...`}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <div className="card">
            {list.map((inv) => (
              <div key={inv.id} className="row-item" style={{ cursor: "pointer" }} onClick={() => openInvestorForm(inv.id)}>
                <div className="row-left">
                  <div>
                    <div className="investor-name">{inv.fullName}</div>
                    <div style={{ fontSize: 12, color: "#64748B", marginTop: 2 }}>
                      {inv.entityType.toUpperCase()} · {panDisplayText(inv.maskedPan, revealIds)} · {(() => {
                        // Bank name and mask always come from the same first real bank (default first).
                        const bank = displayBanks(inv)[0];
                        if (!bank) return "No bank saved";
                        const mask = bankDisplayMask(bank, revealIds);
                        return (
                          <>
                            {bankDisplayName(bank)}
                            {mask && <>{" "}<span style={{ whiteSpace: "nowrap" }}>({mask})</span></>}
                          </>
                        );
                      })()}
                    </div>
                    <div style={{ fontSize: 11, color: "#64748B", marginTop: 2 }}>
                      {displayDemats(inv).length > 0
                        ? displayDemats(inv).map((d) => dematDisplayLabel(d, revealIds)).join(" · ")
                        : "No Demat saved"}
                    </div>
                  </div>
                </div>
                <span className="badge badge-slate">{dematCountForDisplay(inv)} Demat</span>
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
    // Pass 4 (Gemini P1-5): the bank-action card is hidden entirely when nothing needs action.
    const bankActionApps = allApps.filter((a) => {
      const pos = engine.computePosition(a.id, nowIso());
      return pos.plannedAmountPaisa > 0 || !a.submitted || (pos.confirmedBlockedPaisa === 0 && pos.plannedAmountPaisa > 0);
    });

    return (
      <div className="content">
        {bankActionApps.length > 0 && (
        <div className="card form-stack">
          <div style={{ fontSize: 14, fontWeight: 700 }}>Applications needing bank action</div>
          {bankActionApps.slice(0, 40).map((app) => {
            const pos = engine.computePosition(app.id, nowIso());
            return (
              <div key={app.id} className="row-item">
                <div className="row-left">
                  <div>
                    <div className="investor-name">{app.snapshot.investorFullName}</div>
                    <div style={{ fontSize: 12, color: "#64748B" }}>{app.snapshot.ipoName} · {app.submitted ? "Submitted" : "Draft"} · Planned {formatINR(pos.plannedAmountPaisa)}</div>
                  </div>
                </div>
                <div style={{ display: "flex", gap: 4, flexWrap: "wrap", justifyContent: "flex-end" }}>
                  {!app.submitted && <button className="btn btn-sm" onClick={() => { if (guardVaultLockedForEdits()) return; try { engine.submitApplication(app.id, nowIso()); commitLocalMutation(); notify("Application submitted"); } catch (err) { notify(err instanceof Error ? err.message : "Submit failed"); } }}>Mark submitted</button>}
                  <button className="btn btn-sm btn-primary" onClick={() => { setBlockAppId(app.id); setBlockRef(""); setBlockDate(todayDateStr()); setBlockError(null); }}>Confirm bank block</button>
                  <button className="btn btn-sm" onClick={() => openExceptionSheet(app.id)}>Settlement</button>
                  <button className="btn btn-sm" onClick={() => openIpoWorkspace(app.ipoId, "allotments")}>Check allotment</button>
                </div>
              </div>
            );
          })}
        </div>
        )}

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
                      {app.snapshot.ipoName} · {snapshotBankDisplay(app.snapshot.bankName, app.snapshot.maskedBankAccount)}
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
                {app.snapshot.ipoName} · {snapshotBankDisplay(app.snapshot.bankName, app.snapshot.maskedBankAccount)}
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
            <div className="settlement-bank-grid">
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
              if (guardVaultLockedForEdits()) return;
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
                commitLocalMutation();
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
                if (guardVaultLockedForEdits()) return;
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
                  commitLocalMutation();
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
                  if (guardVaultLockedForEdits()) return;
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
                    commitLocalMutation();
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
                  if (guardVaultLockedForEdits()) return;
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
                    commitLocalMutation();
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
                if (guardVaultLockedForEdits()) return;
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
                  commitLocalMutation();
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
                  onChange={(e) => {
                    setSyncPassphrase(e.target.value);
                    syncPassphraseRef.current = e.target.value;
                  }}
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
                      <button className="btn btn-sm" onClick={() => void handleExportConflictBackup()}>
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
              {authUser && (
                <>
                  <input type="password" className="search-input" placeholder="v1 sync passcode (only if cloud PANs are locked)" value={v1CloudPasscode} onChange={(e) => setV1CloudPasscode(e.target.value)} />
                  <button className="btn btn-sm" onClick={() => void handleImportV1Cloud()}>
                    <Database size={13} /> Import legacy v1 cloud data (read-only)
                  </button>
                </>
              )}
              {hasV1LocalData && (
                <button className="btn btn-sm btn-primary" onClick={handleMigrateV1Local}>
                  <Database size={13} /> Migrate Existing v1 Data (Non-Destructive)
                </button>
              )}
              {engine.investors.size > 0 && (
                <button
                  className="btn btn-sm btn-teal"
                  onClick={() => {
                    void handleRecoverV1Pans().catch((err) =>
                      setBackupStatus(err instanceof Error ? err.message : "PAN recovery failed.", true)
                    );
                  }}
                >
                  <Database size={13} /> Recover saved PANs from v1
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
                placeholder="Backup export passphrase"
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
                Restoring replaces the current data on this device with the decrypted backup.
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
          <div className="card" style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
              <div>
                <div style={{ fontSize: 13, fontWeight: 700 }}>Remember password on this device</div>
                <div style={{ fontSize: 11, color: "#64748B" }}>
                  {rememberDevice && hasRememberedKey
                    ? "Active — unlocks automatically without nagging"
                    : "Unlocks automatically on this device when saved"}
                </div>
              </div>
              <input
                type="checkbox"
                checked={rememberDevice}
                onChange={(e) => updateRememberDevice(e.target.checked)}
                style={{ width: 18, height: 18, accentColor: "#0D9488" }}
              />
            </div>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
              <div>
                <div style={{ fontSize: 13, fontWeight: 700 }}>5-Minute Idle Auto-Lock</div>
                <div style={{ fontSize: 11, color: "#64748B" }}>
                  {autoLockEnabled
                    ? "Locks vault after 5m of inactivity"
                    : "Off (manual lock always available below)"}
                </div>
              </div>
              <input
                type="checkbox"
                checked={autoLockEnabled}
                onChange={(e) => updateAutoLockEnabled(e.target.checked)}
                style={{ width: 18, height: 18, accentColor: "#0D9488" }}
              />
            </div>
            {hasRememberedKey && (
              <button
                className="btn btn-sm"
                style={{ width: "100%" }}
                onClick={() => {
                  setAccountDrawerOpen(false);
                  lockVaultAndWipeMemory("autolock", true);
                  notify("Forgotten remembered password on this device");
                }}
              >
                Forget remembered password on this device
              </button>
            )}
            <button
              className="btn btn-sm"
              style={{ width: "100%" }}
              onClick={() => {
                setAccountDrawerOpen(false);
                lockVaultAndWipeMemory("autolock", true);
              }}
            >
              <Lock size={13} /> Lock App Now
            </button>
          </div>
        </div>
      </div>
    );
  };

  // -----------------------------------------------------------------------
  // Pass 3 production screens: Investors, IPO terms, bank blocks, allotments
  // -----------------------------------------------------------------------
  const newId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

  /** Shared close for Cancel and backdrop tap: discards staged edits and clears transient secrets/errors. */
  const closeInvestorForm = () => {
    setInvestorForm(null);
    setInvestorFormError(null);
    setInvestorPassphraseInput("");
    setShowAllEligibility(false);
    setPanMismatchConfirmed(null);
    setBankWarningConfirmed({});
  };

  const openInvestorForm = (id: string | null) => {
    setInvestorFormError(null);
    // A passphrase typed for another investor must never carry over.
    setInvestorPassphraseInput("");
    setShowAllEligibility(false);
    setPanMismatchConfirmed(null);
    setBankWarningConfirmed({});
    if (!id) {
      setInvestorForm({
        id: null,
        fullName: "",
        entityType: "individual",
        pan: "",
        demats: [{ id: newId("DM"), broker: "", demat: "", maskedDemat: "" }],
        banks: [{ id: newId("BK"), bankName: "", account: "", maskedAccount: "" }],
        shareholderIpos: [],
        employeeIpos: [],
        policyholderIpos: [],
      });
      return;
    }
    const inv = engine.investors.get(id);
    if (!inv) return;
    setInvestorForm({
      id,
      fullName: inv.fullName,
      entityType: inv.entityType,
      pan: "",
      // Pass 3 B: the default labels "Primary Broker" / "Primary Bank" are never shown as editable text.
      // Pass 3 H: a saved blank-looking row keeps its saved mask and is marked savedUnverified so a
      // later save keeps it (it may be an old short ID) unless the user removes it.
      demats: inv.demats.map((d) => {
        const saved = { id: d.id, broker: d.broker, demat: "", maskedDemat: d.maskedDemat };
        const blank = isBlankDematFormRow(saved);
        const broker = d.broker.trim().toLowerCase() === "primary broker" ? "" : d.broker;
        return { ...saved, broker, savedUnverified: blank };
      }),
      banks: inv.banks.map((b) => {
        const saved = { id: b.id, bankName: b.bankName, account: "", maskedAccount: b.maskedAccount };
        const blank = isBlankBankFormRow(saved);
        const bankName = b.bankName.trim().toLowerCase() === "primary bank" ? "" : b.bankName;
        return { ...saved, bankName, savedUnverified: blank };
      }),
      shareholderIpos: [...(inv.eligibleShareholderIpos ?? [])],
      employeeIpos: [...(inv.eligibleEmployeeIpos ?? [])],
      policyholderIpos: [...(inv.eligiblePolicyholderIpos ?? [])],
    });
  };

  /** Item 16: short description of the first format problem, shown on the Save button; null when all typed IDs are valid. */
  const investorSaveProblem = (form: InvestorForm): string | null => {
    if (checkPan(form.pan, form.entityType).kind === "invalid") return "Fix the PAN before saving";
    const badDemat = form.demats.findIndex((d) => checkDematId(d.demat).kind === "invalid");
    if (badDemat >= 0) return `Fix Demat ${badDemat + 1} ID before saving`;
    const badBank = form.banks.findIndex((b) => checkBankAccount(b.account).kind === "invalid");
    if (badBank >= 0) return `Fix Bank ${badBank + 1} account number before saving`;
    const warnBank = form.banks.findIndex((b) => {
      const bc = checkBankAccount(b.account);
      return bc.kind === "warning" && bankWarningConfirmed[b.id] !== normaliseBankAccountInput(b.account);
    });
    if (warnBank >= 0) return `Confirm the Bank ${warnBank + 1} account warning to save`;
    const pc = checkPan(form.pan, form.entityType);
    if (pc.kind === "valid" && investorFormError) {
      const clash = findDuplicateInvestorPan(pc.pan, engine.investors.values(), engine.panVault, form.id);
      if (clash && investorFormError === duplicatePanMessage(clash.fullName)) return "Fix the duplicate PAN before saving";
    }
    if (pc.kind === "valid" && pc.mismatchWarning && panMismatchConfirmed !== `${pc.pan}|${form.entityType}`) return "Confirm the PAN / Entity type warning to save";
    return null;
  };

  const saveInvestorForm = async () => {
    if (guardVaultLockedForEdits()) return;
    if (!investorForm) return;
    const name = investorForm.fullName.trim();
    if (!name) {
      setInvestorFormError("Enter the full investor / entity name.");
      return;
    }
    const existing = investorForm.id ? engine.investors.get(investorForm.id) : undefined;
    const refs = existing ? referencedAccountIds(existing.id, engine.applications.values()) : { demats: new Set<string>(), banks: new Set<string>() };
    // Blank-row fix: rows added by mistake and left empty are dropped here, duplicates are rejected,
    // and a Demat / bank still used by this investor's applications cannot be removed.
    // Pass 3 E/H: referenced blank rows and saved unverified rows are kept (never counted as real).
    const dematRes = normaliseDematFormRows(investorForm.demats, { referencedIds: refs.demats });
    if (!dematRes.ok) {
      setInvestorFormError(dematRes.error);
      return;
    }
    const bankRes = normaliseBankFormRows(investorForm.banks, { referencedIds: refs.banks });
    if (!bankRes.ok) {
      setInvestorFormError(bankRes.error);
      return;
    }
    const demats = dematRes.rows;
    const banks = bankRes.rows;
    if (existing) {
      const missingDemat = existing.demats.find((d) => refs.demats.has(d.id) && !demats.some((x) => x.id === d.id));
      if (missingDemat) {
        setInvestorFormError(`The Demat account "${dematBrokerDisplayName(missingDemat)}" is used by this investor's applications, so it cannot be removed.`);
        return;
      }
      const missingBank = existing.banks.find((b) => refs.banks.has(b.id) && !banks.some((x) => x.id === b.id));
      if (missingBank) {
        setInvestorFormError(`The bank account "${bankDisplayName(missingBank)}" is used by this investor's applications, so it cannot be removed.`);
        return;
      }
      // A referenced account must also not be blanked out (e.g. by clearing the only row's fields).
      const blankedDemat = existing.demats.find(
        (d) => refs.demats.has(d.id) && !isBlankSavedDemat(d) && demats.some((x) => x.id === d.id && isBlankSavedDemat(x))
      );
      if (blankedDemat) {
        setInvestorFormError(`The Demat account "${dematBrokerDisplayName(blankedDemat)}" is used by this investor's applications, so it cannot be cleared.`);
        return;
      }
      const blankedBank = existing.banks.find(
        (b) => refs.banks.has(b.id) && !isBlankSavedBank(b) && banks.some((x) => x.id === b.id && isBlankSavedBank(x))
      );
      if (blankedBank) {
        setInvestorFormError(`The bank account "${bankDisplayName(blankedBank)}" is used by this investor's applications, so it cannot be cleared.`);
        return;
      }
    }
    const panCheck = checkPan(investorForm.pan, investorForm.entityType);
    if (panCheck.kind === "invalid") {
      setInvestorFormError(panCheck.error);
      return;
    }
    const typedPan = panCheck.kind === "valid" ? panCheck.pan : "";
    if (typedPan.length === 10) {
      const clash = findDuplicateInvestorPan(typedPan, engine.investors.values(), engine.panVault, existing?.id);
      if (clash) {
        setPanMismatchConfirmed(null);
        setInvestorFormError(duplicatePanMessage(clash.fullName));
        return;
      }
    }
    if (panCheck.kind === "valid" && panCheck.mismatchWarning && panMismatchConfirmed !== `${typedPan}|${investorForm.entityType}`) {
      setInvestorFormError(panCheck.mismatchWarning);
      return;
    }
    // Pass 3 G: atypical bank entries need one explicit confirmation each.
    for (const b of investorForm.banks) {
      const bc = checkBankAccount(b.account);
      if (bc.kind === "warning" && bankWarningConfirmed[b.id] !== normaliseBankAccountInput(b.account)) {
        setInvestorFormError(`Bank account ${investorForm.banks.indexOf(b) + 1}: ${bc.warning}`);
        return;
      }
    }
    // Defaults: keep the existing default when it survives; otherwise prefer the first real row.
    const accounts: Pick<import("./engine/types").InvestorAccount, "demats" | "banks" | "defaultDematId" | "defaultBankId"> = {
      demats,
      banks,
      defaultDematId:
        existing && demats.some((d) => d.id === existing.defaultDematId)
          ? existing.defaultDematId
          : (demats.find((d) => !isBlankSavedDemat(d)) ?? demats[0]!).id,
      defaultBankId:
        existing && banks.some((b) => b.id === existing.defaultBankId)
          ? existing.defaultBankId
          : (banks.find((b) => !isBlankSavedBank(b)) ?? banks[0]!).id,
    };
    // Moves a default that points at a blank placeholder to a real row, and aligns isPrimary with the default.
    finaliseInvestorAccounts(accounts);
    const id = existing?.id ?? newId("INV");
    const invRes = await runAppSaveInvestorPanFlow({
      investor: {
        id,
        fullName: name,
        entityType: investorForm.entityType,
        demats: accounts.demats,
        banks: accounts.banks,
        defaultDematId: accounts.defaultDematId,
        defaultBankId: accounts.defaultBankId,
        eligibleShareholderIpos: investorForm.shareholderIpos,
        eligibleEmployeeIpos: investorForm.employeeIpos,
        eligiblePolicyholderIpos: investorForm.policyholderIpos,
      },
      rawPan: typedPan,
      existingInvestor: existing,
      fallbackNoPanHash: "no-pan-" + newId("INV"),
      currentSyncPassphrase: syncPassphraseRef.current,
      investorPassphraseInput,
      minPassphraseLength: MIN_PASSPHRASE_LENGTH,
      engine,
      rememberController: rememberControllerRef.current,
      onCommitLocalMutation: () => {
        if (
          syncPassphraseRef.current.length < MIN_PASSPHRASE_LENGTH &&
          investorPassphraseInput.length >= MIN_PASSPHRASE_LENGTH
        ) {
          setSyncPassphrase(investorPassphraseInput);
          syncPassphraseRef.current = investorPassphraseInput;
        }
        commitLocalMutation();
      },
    });
    if (!invRes.ok) {
      setInvestorFormError(invRes.error ?? "Could not save investor.");
      return;
    }
    // Staged "Remove saved PAN" takes effect only now, on Save (and only if no replacement PAN was typed).
    let removedPan = false;
    if (existing && investorForm.removeSavedPan && typedPan.length === 0 && engine.panVault.has(existing.id)) {
      engine.removeInvestorPan(existing.id);
      commitLocalMutation();
      removedPan = true;
    }
    closeInvestorForm();
    // One combined message, so the removal notice is not immediately overwritten.
    notify((existing ? `Updated ${name}` : `Added ${name}`) + (removedPan ? " · Removed saved PAN from vault" : ""));
  };

  const openIpoForm = (id: string | null) => {
    setIpoFormError(null);
    const today = todayDateStr();
    if (!id) {
      setIpoForm({
        id: null,
        name: "",
        board: "mainboard",
        openDate: today,
        closeDate: today,
        allotmentDate: today,
        unlockLocal: today + "T18:00",
        listingDate: today,
        lowerRs: "",
        upperRs: "",
        lotSize: "",
        finalRs: "",
        registrar: "",
        shareholder: false,
        employee: false,
        policyholder: false,
        employeeDiscRs: "0",
        shareholderDiscRs: "0",
        policyholderDiscRs: "0",
      });
      return;
    }
    const ipo = engine.ipos.get(id);
    if (!ipo) return;
    setIpoForm({
      id,
      name: ipo.name,
      board: ipo.board,
      openDate: ipo.openDate,
      closeDate: ipo.closeDate,
      allotmentDate: ipo.allotmentDate,
      unlockLocal: ipo.asbaUnlockDatetime.slice(0, 16),
      listingDate: ipo.listingDate,
      lowerRs: String(ipo.lowerBandPaisa / 100),
      upperRs: String(ipo.upperBandPaisa / 100),
      lotSize: String(ipo.lotSize),
      // Pass 4 (Gemini P1-2): leave blank when no explicit final price exists, so unrelated edits
      // never save an accidental final-price override equal to the upper band.
      finalRs: ipo.finalIssuePricePaisa === null ? "" : String(ipo.finalIssuePricePaisa / 100),
      registrar: ipo.registrar,
      shareholder: ipo.quotas.shareholder.enabled,
      employee: ipo.quotas.employee.enabled,
      policyholder: ipo.quotas.policyholder.enabled,
      employeeDiscRs: String(ipo.quotas.employee.discountPerSharePaisa / 100),
      shareholderDiscRs: String(ipo.quotas.shareholder.discountPerSharePaisa / 100),
      policyholderDiscRs: String(ipo.quotas.policyholder.discountPerSharePaisa / 100),
    });
  };

  const saveIpoForm = () => {
    if (guardVaultLockedForEdits()) return;
    if (!ipoForm) return;
    const name = ipoForm.name.trim();
    const upper = parseRupeeInputToPaisa(ipoForm.upperRs);
    const lower = parseRupeeInputToPaisa(ipoForm.lowerRs || ipoForm.upperRs);
    const lot = Math.floor(Number(ipoForm.lotSize));
    if (!name || !upper || upper <= 0 || !lower || lower <= 0 || !Number.isSafeInteger(lot) || lot <= 0) {
      setIpoFormError("Enter IPO name, price band and a positive lot size.");
      return;
    }
    // Duplicate guard: the same IPO added twice would split its applications across two records.
    const nameKey = name.toLowerCase().replace(/\s+/g, " ");
    const sameName = [...engine.ipos.values()].find(
      (o) => o.id !== ipoForm.id && o.name.trim().toLowerCase().replace(/\s+/g, " ") === nameKey
    );
    if (sameName) {
      setIpoFormError(`An IPO named "${sameName.name}" already exists. Open it from the IPOs tab instead of adding it again.`);
      return;
    }
    const dates = [ipoForm.openDate, ipoForm.closeDate, ipoForm.allotmentDate, ipoForm.listingDate];
    if (dates.some((d) => !/^\d{4}-\d{2}-\d{2}$/.test(d)) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(ipoForm.unlockLocal)) {
      setIpoFormError("Enter all timeline dates.");
      return;
    }
    const disc = (v: string) => parseRupeeInputToPaisa(v || "0") ?? 0;
    // Pass 4 (Gemini P1-2): validate discounts and final price BEFORE mutating anything.
    const quotaInputs = [
      { key: "shareholder", label: "Shareholder", enabled: ipoForm.shareholder, discount: disc(ipoForm.shareholderDiscRs) },
      { key: "employee", label: "Employee", enabled: ipoForm.employee, discount: disc(ipoForm.employeeDiscRs) },
      { key: "policyholder", label: "Policyholder", enabled: ipoForm.policyholder, discount: disc(ipoForm.policyholderDiscRs) },
    ];
    for (const q of quotaInputs) {
      if (!Number.isSafeInteger(q.discount) || q.discount < 0) {
        setIpoFormError(`${q.label} discount must be ₹0 or more.`);
        return;
      }
      if (q.enabled && q.discount >= upper) {
        setIpoFormError(`${q.label} discount (${formatINR(q.discount)}) must be less than the upper band (${formatINR(upper)}).`);
        return;
      }
    }
    const finalText = ipoForm.finalRs.trim();
    const finalPx = finalText ? parseRupeeInputToPaisa(finalText) : null;
    if (finalText && (finalPx === null || finalPx <= 0)) {
      setIpoFormError("Final issue price must be a positive amount, or left blank to use the upper band.");
      return;
    }
    if (finalPx !== null) {
      const maxEnabledDiscount = Math.max(0, ...quotaInputs.filter((q) => q.enabled).map((q) => q.discount));
      if (finalPx <= maxEnabledDiscount) {
        setIpoFormError(`Final issue price (${formatINR(finalPx)}) must be greater than the largest enabled quota discount (${formatINR(maxEnabledDiscount)}).`);
        return;
      }
      if (finalPx > upper) {
        setIpoFormError(`Final issue price (${formatINR(finalPx)}) cannot be above the upper band (${formatINR(upper)}).`);
        return;
      }
    }
    const unlock = ipoForm.unlockLocal.length === 16 ? ipoForm.unlockLocal + ":00+05:30" : ipoForm.unlockLocal;
    try {
      let savedIpoId: string;
      if (!ipoForm.id) {
        savedIpoId = newId("IPO");
        engine.addIpo({
          id: savedIpoId,
          name,
          board: ipoForm.board,
          status: ipoForm.closeDate < todayDateStr() ? "closed" : "open",
          openDate: ipoForm.openDate,
          closeDate: ipoForm.closeDate,
          allotmentDate: ipoForm.allotmentDate,
          asbaUnlockDatetime: unlock,
          listingDate: ipoForm.listingDate,
          timelineSource: "Entered manually",
          timelineVerifiedAt: nowIso(),
          timelineStatus: "verified",
          timelineTimezone: "Asia/Kolkata",
          timelineVersion: 1,
          lowerBandPaisa: Math.min(lower, upper),
          upperBandPaisa: upper,
          finalIssuePricePaisa: null,
          lotSize: lot,
          registrar: ipoForm.registrar.trim() || "Registrar TBA",
          quotas: {
            shareholder: { enabled: ipoForm.shareholder, maxAmountPaisa: LAKH_2, discountPerSharePaisa: disc(ipoForm.shareholderDiscRs), combinableWithMain: true },
            employee: { enabled: ipoForm.employee, maxAmountPaisa: LAKH_5, discountPerSharePaisa: disc(ipoForm.employeeDiscRs), combinableWithMain: true },
            policyholder: { enabled: ipoForm.policyholder, maxAmountPaisa: LAKH_2, discountPerSharePaisa: disc(ipoForm.policyholderDiscRs), combinableWithMain: true },
          },
          duplicatePolicy: { policyId: "SEBI-STD-V1", allowReservedWithMain: true, allowMultipleReserved: true },
        });
      } else {
        const ipo = engine.ipos.get(ipoForm.id);
        if (!ipo) throw new Error("IPO not found.");
        savedIpoId = ipo.id;
        const hasApps = [...engine.applications.values()].some((a) => a.ipoId === ipo.id);
        ipo.name = name;
        ipo.registrar = ipoForm.registrar.trim() || ipo.registrar;
        ipo.openDate = ipoForm.openDate;
        ipo.closeDate = ipoForm.closeDate;
        ipo.listingDate = ipoForm.listingDate;
        if (!hasApps) {
          ipo.board = ipoForm.board;
          ipo.lowerBandPaisa = Math.min(lower, upper);
          ipo.upperBandPaisa = upper;
          ipo.lotSize = lot;
        }
        ipo.quotas.shareholder.enabled = ipoForm.shareholder;
        ipo.quotas.employee.enabled = ipoForm.employee;
        ipo.quotas.policyholder.enabled = ipoForm.policyholder;
        if (!hasApps) {
          ipo.quotas.shareholder.discountPerSharePaisa = disc(ipoForm.shareholderDiscRs);
          ipo.quotas.employee.discountPerSharePaisa = disc(ipoForm.employeeDiscRs);
          ipo.quotas.policyholder.discountPerSharePaisa = disc(ipoForm.policyholderDiscRs);
        }
        if (ipo.allotmentDate !== ipoForm.allotmentDate || ipo.asbaUnlockDatetime !== unlock) {
          engine.updateIpoTimeline({
            ipoId: ipo.id,
            newAllotmentDate: ipoForm.allotmentDate,
            newAsbaUnlockDatetime: unlock,
            reason: "IPO terms edited",
            source: "User edited IPO terms",
            changedAt: nowIso(),
          });
        }
      }
      // Look the saved IPO up by its id (never by name: names are not unique).
      const saved = engine.ipos.get(savedIpoId);
      if (saved && finalPx !== null && finalPx !== saved.finalIssuePricePaisa) {
        engine.setFinalIssuePrice(saved.id, finalPx, "Final issue price set in IPO terms");
      }
      setIpoForm(null);
      commitLocalMutation();
      notify("IPO terms saved");
    } catch (err) {
      setIpoFormError(err instanceof Error ? err.message : "Could not save IPO terms.");
    }
  };

  const applyProposedTimeline = (change: ProposedTimelineChange) => {
    if (guardVaultLockedForEdits()) return;
    try {
      const ipo = engine.ipos.get(change.ipoId);
      if (!ipo) return;
      ipo.openDate = change.proposed.openDate;
      ipo.closeDate = change.proposed.closeDate;
      ipo.listingDate = change.proposed.listingDate;
      engine.updateIpoTimeline({
        ipoId: ipo.id,
        newAllotmentDate: change.proposed.allotmentDate,
        newAsbaUnlockDatetime: change.proposed.asbaUnlockDatetime,
        reason: "Applied proposed live-feed timeline",
        source: "Live NSE feed (user confirmed)",
        changedAt: nowIso(),
      });
      setProposedTimelineChanges((prev) => prev.filter((c) => c.ipoId !== change.ipoId));
      commitLocalMutation();
      notify(`Applied proposed timeline for ${change.ipoName}`);
    } catch (err) {
      notify(err instanceof Error ? err.message : "Could not apply timeline change");
    }
  };

  const confirmBankBlock = (appId: string, ref: string, bankDate: string) => {
    if (guardVaultLockedForEdits()) return;
    const app = engine.applications.get(appId);
    if (!app) return;
    if (!ref.trim()) throw new Error("Enter the bank reference for this block.");
    if (!app.submitted) engine.submitApplication(appId, nowIso());
    engine.appendCapitalEvent({
      idempotencyKey: `block-${appId}-${ref.trim().toLowerCase()}`,
      applicationId: appId,
      type: "BLOCK_CONFIRMED",
      amountPaisa: app.snapshot.appliedAmountPaisa,
      bankTransactionDate: bankDate || todayDateStr(),
      serverReceivedAt: nowIso(),
      evidenceReference: ref.trim(),
    });
  };

  const closeManualAllotment = () => {
    setManualAllotAppId(null);
    setManualAllotError(null);
    setManualAllotShares("");
  };

  /** Opens Manual allotment for one application, seeded from that application's own current state. */
  const openManualAllotment = (appId: string) => {
    const app = engine.applications.get(appId);
    const st = app?.allotmentStatus;
    const status: AllotmentStatus = st === "partial" || st === "not_allotted" || st === "allotted" ? st : "allotted";
    setManualAllotStatus(status);
    setManualAllotShares(status !== "not_allotted" && app && app.allottedShares > 0 ? String(app.allottedShares) : "");
    setManualAllotError(null);
    setManualAllotAppId(appId);
  };

  const recordManualAllotment = () => {
    if (guardVaultLockedForEdits()) return;
    if (!manualAllotAppId) return;
    const app = engine.applications.get(manualAllotAppId);
    if (!app) return;
    const rawShares = manualAllotShares.trim();
    if (manualAllotStatus !== "not_allotted") {
      if (!/^\d+$/.test(rawShares) || Number(rawShares) <= 0) {
        setManualAllotError(manualAllotStatus === "partial" ? "Enter how many shares were allotted (a whole number above 0)." : "Enter the allotted shares (a whole number above 0), or choose Not allotted.");
        return;
      }
    }
    const shares = manualAllotStatus === "not_allotted" ? 0 : Number(rawShares);
    try {
      if (!app.submitted) engine.submitApplication(app.id, nowIso());
      engine.recordAllotmentCheck({
        applicationId: app.id,
        checkedAt: nowIso(),
        bankDate: todayDateStr(),
        status: manualAllotStatus,
        allottedShares: manualAllotStatus === "not_allotted" ? 0 : shares,
        provenance: "manual_confirmed",
        idempotencyKey: `manual-allot-${app.id}-${manualAllotStatus}-${shares}-${engine.getAllotmentHistory(app.id).length}`,
        rawNote: "Manual allotment entry",
      });
      closeManualAllotment();
      commitLocalMutation();
      notify("Allotment recorded");
    } catch (err) {
      // Show the error inside the sheet, not behind its backdrop.
      setManualAllotError(err instanceof Error ? err.message : "Could not record allotment");
    }
  };

  const importPublishedAllotments = async (ipoId: string) => {
    if (guardVaultLockedForEdits()) return;
    setAllotmentCheckBusy(true);
    setAllotmentCheckMsg(null);
    try {
      const key = await loadDeviceResultsPrivateKey();
      if (!key) throw new Error("This device has no results key, so the published results file cannot be decrypted. Enter results manually.");
      const enc = await fetchEncryptedResultsFile(import.meta.env.BASE_URL);
      const dec = await decryptPublishedResults(enc, key);
      const ipo = engine.ipos.get(ipoId);
      if (!ipo) throw new Error("IPO not found.");
      let applied = 0;
      let skippedOtherIpo = 0;
      let skippedUnmatched = 0;
      for (const entry of dec.results) {
        // Pass 4 (Gemini P0-4): the published file holds results for many IPOs. Only entries that
        // belong to the selected IPO may be applied; everything else is skipped and counted.
        if (!publishedEntryMatchesIpo(entry, ipo)) {
          skippedOtherIpo++;
          continue;
        }
        const app = [...engine.applications.values()].find(
          (a) =>
            a.ipoId === ipoId &&
            (a.snapshot.investorFullName.toLowerCase() === entry.account.toLowerCase() ||
              a.investorId === entry.account)
        );
        if (!app) {
          skippedUnmatched++;
          continue;
        }
        if (entry.status === "Awaiting") continue;
        const status: AllotmentStatus = entry.status === "Allotted" ? ((entry.shares ?? 0) < app.snapshot.sharesApplied && (entry.shares ?? 0) > 0 ? "partial" : "allotted") : "not_allotted";
        try {
          if (!app.submitted) engine.submitApplication(app.id, nowIso());
          engine.recordAllotmentCheck({
            applicationId: app.id,
            checkedAt: entry.checkedAt || nowIso(),
            bankDate: todayDateStr(),
            status,
            allottedShares: status === "not_allotted" ? 0 : entry.shares ?? 0,
            provenance: "registrar_verified",
            idempotencyKey: `results-file-${app.id}-${entry.status}-${entry.shares ?? 0}`,
            rawNote: "Imported from published encrypted results",
          });
          applied++;
        } catch {
          /* keep going; individual rule failures are reported in the summary */
        }
      }
      if (applied > 0) commitLocalMutation();
      else refresh();
      setAllotmentCheckMsg(
        `Imported published results for ${applied} application(s) in ${ipo.name}. Skipped ${skippedOtherIpo} entr${skippedOtherIpo === 1 ? "y" : "ies"} belonging to other IPOs` +
          (skippedUnmatched > 0 ? ` and ${skippedUnmatched} entr${skippedUnmatched === 1 ? "y" : "ies"} with no matching application` : "") +
          "."
      );
    } catch (err) {
      setAllotmentCheckMsg(err instanceof Error ? err.message : "Could not import published results.");
    } finally {
      setAllotmentCheckBusy(false);
    }
  };

  const handleSetVaultPassphrase = async (passphrase: string) => {
    if (guardVaultLockedForEdits()) return;
    const shouldRemember = rememberDeviceRef.current;
    const res = await runAppSetVaultPassphraseFlow({
      passphrase,
      minPassphraseLength: MIN_PASSPHRASE_LENGTH,
      pendingV1Pans,
      engine,
      rememberController: rememberControllerRef.current,
      onSyncPassphraseReady: (p) => {
        setSyncPassphrase(p);
        syncPassphraseRef.current = p;
      },
      onCommitAndAwaitPersist: async () => {
        if (Object.keys(pendingV1Pans).length > 0) {
          setPendingV1Pans({});
        }
        commitLocalMutation();
        await persistChainRef.current;
      },
    });
    if (!res.ok) {
      throw new Error(res.error ?? "Could not save lock password.");
    }
    notify(
      res.remembered
        ? "Lock password saved & remembered on this device"
        : shouldRemember
          ? "Lock password saved (could not remember on this device — storage unavailable)"
          : "Lock password saved"
    );
  };

  const handleSaveSinglePan = async (investorId: string, pan: string, opts?: { confirmMismatch?: boolean }) => {
    if (guardVaultLockedForEdits()) return;
    await runAppSaveSinglePanFlow({
      investorId,
      pan,
      opts,
      engine,
      getCurrentSyncPassphrase: () => syncPassphraseRef.current,
      minPassphraseLength: MIN_PASSPHRASE_LENGTH,
      onCommitLocalMutation: () => commitLocalMutation(),
      onRollback: () => refresh(),
      onSaved: () => notify("Saved PAN encrypted in vault"),
    });
  };

  /**
   * ChatGPT + Gemini Guardrail #5:
   * Recovers full PANs from untouched local v1 storage AND (when signed in) read-only legacy v1
   * Firestore accounts. Requires an active vault passphrase before saving, verifies encrypted
   * persistence before offering plaintext local v1 cleanup, and reports an honest count summary.
   */
  const handleRecoverV1Pans = async (v1PasscodeOverride?: string): Promise<string> => {
    if (guardVaultLockedForEdits()) return "Unlock your vault first before recovering PANs.";
    if (syncPassphraseRef.current.length < MIN_PASSPHRASE_LENGTH) {
      throw new Error(`Set a vault passphrase (min ${MIN_PASSPHRASE_LENGTH} chars) before recovering PANs.`);
    }

    const localKeyAccounts = new Map<string, V1Account[]>();
    const seenRawLocal = new Set<string>();
    const mergedAccounts: V1Account[] = [];
    const seenAccountKeys = new Set<string>();

    const pushUniqueAccounts = (accounts: V1Account[]) => {
      for (const acc of accounts) {
        const panCandidate = (acc.panFull || acc.pan || "").trim().toUpperCase();
        const dedupKey = `${acc.id ?? ""}|${(acc.name ?? "").trim().toUpperCase()}|${panCandidate}`;
        if (seenAccountKeys.has(dedupKey)) continue;
        seenAccountKeys.add(dedupKey);
        mergedAccounts.push(acc);
      }
    };

    for (const key of [V1_LOCALSTORAGE_KEY, V1_BACKUP_PRESERVE_KEY]) {
      try {
        const raw = localStorage.getItem(key);
        if (raw) {
          const parsed = JSON.parse(raw) as Partial<V1Database>;
          if (Array.isArray(parsed?.accounts) && parsed.accounts.length > 0) {
            localKeyAccounts.set(key, parsed.accounts);
            // Deduplicate identical local copies (e.g. post-migration backup mirror)
            if (!seenRawLocal.has(raw)) {
              seenRawLocal.add(raw);
              pushUniqueAccounts(parsed.accounts);
            }
          }
        }
      } catch {
        /* ignore malformed local entry */
      }
    }

    let cloudLockedAccounts = 0;
    let cloudEncryptedAccounts = 0;
    const effectiveV1Passcode = v1PasscodeOverride || v1CloudPasscode || undefined;
    if (authUser) {
      try {
        const cloudRes = await readV1CloudDatabase(authUser.uid, effectiveV1Passcode);
        cloudLockedAccounts = cloudRes.lockedAccounts;
        cloudEncryptedAccounts = cloudRes.encryptedAccounts;
        if (cloudRes.db.accounts.length > 0) {
          pushUniqueAccounts(cloudRes.db.accounts);
        }
      } catch (err: unknown) {
        // ChatGPT P1 + Gemini P1-1: never swallow wrong v1 cloud passcode errors when a passcode
        // was explicitly supplied or when no local accounts exist.
        const errObj = err instanceof Error ? err : new Error("Failed to read legacy v1 cloud accounts.");
        if (effectiveV1Passcode || mergedAccounts.length === 0 || /passcode/i.test(errObj.message)) {
          throw errObj;
        }
      }
    }

    if (mergedAccounts.length === 0) {
      return "No v1 local or cloud accounts found to recover PANs from.";
    }

    const existingPans = Object.fromEntries(engine.panVault.entries());
    const investorsList = [...engine.investors.values()];
    const report = recoverV1PansForInvestors({ accounts: mergedAccounts }, investorsList, existingPans);
    const recoveredPans: Record<string, string> = {};
    for (const [invId, pan] of Object.entries(report.matched)) {
      engine.setInvestorPan(invId, pan);
      recoveredPans[invId] = pan;
    }

    const localKeysWithPans = new Set<string>();
    if (report.summary.recovered > 0) {
      const recoveredSet = new Set(Object.values(recoveredPans).map((p) => p.toUpperCase()));
      for (const [key, accounts] of localKeyAccounts.entries()) {
        if (accounts.some((a) => recoveredSet.has((a.panFull || a.pan || "").trim().toUpperCase()))) {
          localKeysWithPans.add(key);
        }
      }
    }

    let cleanupNote = "";
    if (report.summary.recovered > 0) {
      const persistOk = await commitLocalMutation();
      // ChatGPT P1 + Gemini P1-1: explicitly verify persistence return value, reload the saved
      // encrypted cache, decrypt with active passphrase, and confirm every recovered PAN matches
      // its investor via panMatchesInvestor() before offering plaintext local v1 deletion.
      const verification = await verifyEncryptedPanPersistence({
        persistOk,
        expectedPans: recoveredPans,
        investors: investorsList,
        passphrase: syncPassphraseRef.current,
      });

      if (!verification.verified) {
        cleanupNote = ` Warning: encrypted read-back verification failed (${verification.reason ?? "unknown error"}); legacy plaintext v1 copy was preserved.`;
      } else if (localKeysWithPans.size > 0) {
        let removedAny = false;
        let remainAny = false;
        for (const k of localKeysWithPans) {
          if (k === V1_LOCALSTORAGE_KEY && typeof window !== "undefined") {
            const ok = window.confirm(
              `Encrypted vault save verified for ${report.summary.recovered} PAN(s). Remove the legacy plaintext "${k}" copy from this browser now?`
            );
            if (ok) {
              try {
                localStorage.removeItem(k);
                removedAny = true;
              } catch {
                remainAny = true;
              }
            } else {
              remainAny = true;
            }
          } else {
            remainAny = true;
          }
        }
        if (removedAny && !remainAny) {
          cleanupNote = " Legacy plaintext v1 local copy removed.";
        } else if (remainAny) {
          cleanupNote = " Note: a legacy plaintext v1 backup copy still remains in browser storage.";
        }
      }
    }

    const lockedNote =
      cloudLockedAccounts > 0
        ? ` ${cloudLockedAccounts} of ${cloudEncryptedAccounts} legacy v1 cloud account(s) remained locked (enter your v1 sync passcode to unlock them).`
        : "";
    const summary = `PAN recovery: ${report.summary.recovered} recovered, ${report.summary.alreadyPresent} already saved, ${report.summary.missing} missing, ${report.summary.invalid} invalid, ${report.summary.unmatchedOrAmbiguous} unmatched/ambiguous.${lockedNote}${cleanupNote}`;
    setBackupStatus(summary);
    return summary;
  };

  const handleImportV1Cloud = async () => {
    if (guardVaultLockedForEdits()) return;
    if (!authUser) {
      setBackupStatus("Sign in with Google first to read legacy v1 cloud data.", true);
      return;
    }
    try {
      const res = await readV1CloudDatabase(authUser.uid, v1CloudPasscode || undefined);
      if (res.db.accounts.length + res.db.ipos.length + res.db.apps.length === 0) {
        setBackupStatus("No legacy v1 cloud data found for this account.", true);
        return;
      }
      // Pass 4 (Gemini P1-3): never silently import locked accounts as blank-identifier placeholders.
      if (res.lockedAccounts > 0) {
        const proceed =
          typeof window !== "undefined" &&
          window.confirm(
            `${res.lockedAccounts} legacy account(s) are locked${res.hasVault ? " by the v1 sync passcode" : ""} and would be imported without their PAN / demat identifiers. ` +
              (v1CloudPasscode ? "The entered v1 passcode did not unlock them. " : "Enter the v1 sync passcode first to decrypt them. ") +
              "Import anyway with blank identifiers?"
          );
        if (!proceed) {
          setBackupStatus(
            `Legacy cloud import paused: ${res.lockedAccounts} account(s) are locked. Enter the v1 sync passcode and import again. Nothing was changed.`,
            true
          );
          return;
        }
      }
      const migrated = migrateV1ToV2(res.db, nowIso());
      // Preserve legacy cloud data locally without plaintext identifiers.
      const safePreserve = JSON.stringify({
        accounts: res.db.accounts.map((a) => ({ ...a, pan: a.pan ? "masked" : "", panFull: "", demat: a.demat ? "masked" : "" })),
        ipos: res.db.ipos,
        apps: res.db.apps,
        prefs: res.db.prefs ?? [],
      });
      try {
        localStorage.setItem(V1_CLOUD_BACKUP_PRESERVE_KEY, safePreserve);
      } catch {
        setBackupStatus(
          "Legacy cloud import stopped: the legacy backup copy could not be preserved on this device (browser storage full or unavailable). Nothing was changed.",
          true
        );
        return;
      }
      engine.restoreState(migrated.snapshot);
      setAllotmentCacheByIpo({});
      const cloudRecovered = Object.entries(migrated.recoveredPans);
      let cloudPansSaved = 0;
      if (cloudRecovered.length > 0 && syncPassphraseRef.current.length >= MIN_PASSPHRASE_LENGTH) {
        for (const [invId, p] of cloudRecovered) {
          engine.setInvestorPan(invId, p);
          cloudPansSaved++;
        }
      } else if (cloudRecovered.length > 0) {
        setPendingV1Pans(migrated.recoveredPans);
      }
      const reset = getPostRestoreUiReset();
      setActiveIpoId(reset.activeIpoId);
      setSheetAppId(reset.sheetAppId);
      setDetailAppId(reset.detailAppId);
      setBulkDelayError(reset.bulkDelayError);
      setSelectedIds(reset.selectedIds);
      setSelectMode(reset.selectMode);
      setSummarySheetOpen(reset.summarySheetOpen);
      setPlanErrors(reset.planErrors);
      setHasV1LocalData(false);
      setV1CloudPasscode("");
      commitLocalMutation();
      setBackupStatus(
        `Imported legacy v1 cloud data: ${migrated.summary.investorsMigrated} investors, ${migrated.summary.iposMigrated} IPOs, ${migrated.summary.applicationsMigrated} apps.` +
          (cloudPansSaved > 0
            ? ` Saved ${cloudPansSaved} PAN(s) encrypted in vault (${migrated.panSummary.missing} missing, ${migrated.panSummary.invalid} invalid).`
            : cloudRecovered.length > 0
            ? ` ${cloudRecovered.length} PAN(s) ready — set a vault passphrase to store them encrypted.`
            : "") +
          (res.lockedAccounts > 0 ? ` Warning: ${res.lockedAccounts} locked account(s) were imported without decrypted PAN / demat identifiers.` : "") +
          " Legacy Firestore documents were not modified."
      );
    } catch (err) {
      setBackupStatus(err instanceof Error ? err.message : "Legacy cloud import failed.", true);
    }
  };

  const renderProductionSheets = () => (
    <>
      {investorForm && (
        <div className="sheet-backdrop" onClick={closeInvestorForm}>
          <div className="sheet-panel form-stack" onClick={(e) => e.stopPropagation()}>
            <div className="sheet-title">{investorForm.id ? "Edit investor / entity" : "Add investor / entity"}</div>
            <label className="field-label">Full name</label>
            <input className="search-input" value={investorForm.fullName} onChange={(e) => setInvestorForm({ ...investorForm, fullName: e.target.value })} />
            <label className="field-label">Entity type</label>
            <div className="pill-row pill-row-wrap">
              {(["individual", "huf", "partnership", "trust", "corporate"] as InvestorEntityType[]).map((t) => (
                <button key={t} className={`pill ${investorForm.entityType === t ? "active" : ""}`} onClick={() => { setPanMismatchConfirmed(null); setInvestorFormError(null); setInvestorForm({ ...investorForm, entityType: t }); }}>
                  {t === "huf" ? "HUF" : t[0]!.toUpperCase() + t.slice(1)}
                </button>
              ))}
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
              <label className="field-label" style={{ margin: 0 }}>
                PAN (saved encrypted in your vault{investorForm.id ? "; leave blank to keep current" : ""})
              </label>
              {investorForm.id && engine.panVault.has(investorForm.id) && !investorForm.removeSavedPan && (
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <span className="badge badge-green" style={{ fontSize: 11 }}>PAN saved ✓</span>
                  <button
                    className="btn btn-sm"
                    style={{ padding: "2px 8px", fontSize: 11 }}
                    onClick={() => {
                      if (guardVaultLockedForEdits()) return;
                      // Staged only: nothing is deleted until "Save investor"; Cancel keeps the PAN.
                      setInvestorForm({ ...investorForm, removeSavedPan: true });
                    }}
                  >
                    Remove saved PAN
                  </button>
                </div>
              )}
              {investorForm.id && investorForm.removeSavedPan && (
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <span className="badge badge-amber" style={{ fontSize: 11 }}>PAN will be removed on Save</span>
                  <button
                    className="btn btn-sm"
                    style={{ padding: "2px 8px", fontSize: 11 }}
                    onClick={() => setInvestorForm({ ...investorForm, removeSavedPan: false })}
                  >
                    Keep PAN
                  </button>
                </div>
              )}
            </div>
            <input
              className="search-input"
              autoCapitalize="characters"
              maxLength={20}
              aria-label="PAN"
              value={investorForm.pan}
              onChange={(e) => {
                setPanMismatchConfirmed(null);
                setInvestorFormError(null);
                const pan = cleanPanInput(e.target.value);
                // Typing a replacement PAN cancels a staged removal, so the banner disappears at once.
                setInvestorForm({ ...investorForm, pan, removeSavedPan: pan.length > 0 ? false : investorForm.removeSavedPan });
              }}
              placeholder={investorForm.id && engine.panVault.has(investorForm.id) ? "Enter new PAN to replace saved PAN" : "ABCPE1234F"}
            />
            {(() => {
              const pc = checkPan(investorForm.pan, investorForm.entityType);
              if (pc.kind === "invalid") return <div className="field-error" role="alert">{pc.error}</div>;
              if (pc.kind === "valid" && pc.mismatchWarning) {
                // A duplicate reported by Save takes precedence; don't also ask to confirm the mismatch.
                const clash = investorFormError ? findDuplicateInvestorPan(pc.pan, engine.investors.values(), engine.panVault, investorForm.id) : null;
                if (clash && investorFormError === duplicatePanMessage(clash.fullName)) return null;
                const key = `${pc.pan}|${investorForm.entityType}`;
                return (
                  <div className="field-warning" role="alert">
                    <div>{pc.mismatchWarning}</div>
                    {panMismatchConfirmed === key ? (
                      <div style={{ fontWeight: 600 }}>Confirmed. Tap "Save investor" to save.</div>
                    ) : (
                      <button type="button" className="btn btn-sm" onClick={() => { setPanMismatchConfirmed(key); setInvestorFormError(null); }}>
                        Confirm: save this PAN anyway
                      </button>
                    )}
                  </div>
                );
              }
              if (pc.kind === "valid") return <div className="field-hint">PAN format OK · {pc.holderType}</div>;
              return null;
            })()}
            {normalizePan(investorForm.pan).length > 0 && syncPassphrase.length < MIN_PASSPHRASE_LENGTH && (
              <div>
                <label className="field-label">Set vault passphrase (min {MIN_PASSPHRASE_LENGTH} chars, required for encrypted PAN storage)</label>
                <input
                  type="password"
                  className="search-input"
                  value={investorPassphraseInput}
                  onChange={(e) => setInvestorPassphraseInput(e.target.value)}
                  placeholder={`Min ${MIN_PASSPHRASE_LENGTH} characters`}
                />
              </div>
            )}
            <div className="field-label">Demat accounts</div>
            {investorForm.demats.map((d, i) => {
              const sole = investorForm.demats.length === 1;
              return (
                <div key={d.id} className="account-card">
                  <div className="account-card-head">
                    <span className="account-card-title">Demat {i + 1}</span>
                    {d.savedUnverified && isBlankDematFormRow(d) && (
                      <span className="badge badge-amber account-unverified" style={{ fontSize: 11 }}>Unverified saved row · kept</span>
                    )}
                    <button
                      type="button"
                      className={`row-remove ${sole ? "row-clear" : ""}`}
                      aria-label={sole ? "Clear Demat account 1" : `Remove Demat account ${i + 1}`}
                      title={sole ? "Clear this Demat account" : "Remove this Demat account"}
                      onClick={() => {
                        // Referential integrity first, for BOTH clearing the last row and removing a row.
                        if (investorForm.id) {
                          const refs = referencedAccountIds(investorForm.id, engine.applications.values());
                          if (refs.demats.has(d.id)) {
                            setInvestorFormError(`Demat account ${i + 1} is used by this investor's applications, so it cannot be ${sole ? "cleared" : "removed"}.`);
                            return;
                          }
                        }
                        setInvestorFormError(null);
                        if (sole) {
                          // Last remaining row: clear it instead of leaving the investor with no Demat row.
                          setInvestorForm({ ...investorForm, demats: [{ ...d, broker: "", demat: "", maskedDemat: "" }] });
                          return;
                        }
                        setInvestorForm({ ...investorForm, demats: investorForm.demats.filter((_, j) => j !== i) });
                      }}
                    >
                      {sole ? "Clear" : (<><Trash2 size={14} aria-hidden="true" /> Remove</>)}
                    </button>
                  </div>
                  <input className="search-input" aria-label={`Demat account ${i + 1} broker`} placeholder="Broker (optional)" value={d.broker} onChange={(e) => {
                    const demats = investorForm.demats.slice();
                    demats[i] = { ...d, broker: e.target.value };
                    setInvestorForm({ ...investorForm, demats });
                  }} />
                  <input className="search-input" aria-describedby={d.maskedDemat && !isBlankDematMask(d.maskedDemat) ? `saved-help-demat-${i}` : undefined} aria-label={`Demat account ${i + 1} DP / client ID`} placeholder={d.maskedDemat && !isBlankDematMask(d.maskedDemat) ? savedIdDisplay(d.maskedDemat, "demat").placeholder : "NSDL (IN+14 digits) or CDSL (16 digits)"} value={d.demat} onChange={(e) => {
                    const demats = investorForm.demats.slice();
                    demats[i] = { ...d, demat: e.target.value };
                    setInvestorForm({ ...investorForm, demats });
                  }} />
                  {d.maskedDemat && !isBlankDematMask(d.maskedDemat) && (
                    <div id={`saved-help-demat-${i}`} className="field-helper">{savedIdDisplay(d.maskedDemat, "demat").helper}</div>
                  )}
                  {(() => {
                    const dc = checkDematId(d.demat);
                    if (dc.kind === "invalid") return <div className="field-error" role="alert">{dc.error}</div>;
                    if (dc.kind === "valid") return <div className="field-hint"><span className="depository-badge">{dc.depository}</span> Demat / BO ID format OK</div>;
                    return null;
                  })()}
                </div>
              );
            })}
            <button className="btn btn-sm" onClick={() => setInvestorForm({ ...investorForm, demats: [...investorForm.demats, { id: newId("DM"), broker: "", demat: "", maskedDemat: "" }] })}>Add Demat account</button>
            <div className="field-label">Bank accounts</div>
            {investorForm.banks.map((b, i) => {
              const sole = investorForm.banks.length === 1;
              return (
                <div key={b.id} className="account-card">
                  <div className="account-card-head">
                    <span className="account-card-title">Bank {i + 1}</span>
                    {b.savedUnverified && isBlankBankFormRow(b) && (
                      <span className="badge badge-amber account-unverified" style={{ fontSize: 11 }}>Unverified saved row · kept</span>
                    )}
                    <button
                      type="button"
                      className={`row-remove ${sole ? "row-clear" : ""}`}
                      aria-label={sole ? "Clear bank account 1" : `Remove bank account ${i + 1}`}
                      title={sole ? "Clear this bank account" : "Remove this bank account"}
                      onClick={() => {
                        if (investorForm.id) {
                          const refs = referencedAccountIds(investorForm.id, engine.applications.values());
                          if (refs.banks.has(b.id)) {
                            setInvestorFormError(`Bank account ${i + 1} is used by this investor's applications, so it cannot be ${sole ? "cleared" : "removed"}.`);
                            return;
                          }
                        }
                        setInvestorFormError(null);
                        if (sole) {
                          setInvestorForm({ ...investorForm, banks: [{ ...b, bankName: "", account: "", maskedAccount: "" }] });
                          return;
                        }
                        setInvestorForm({ ...investorForm, banks: investorForm.banks.filter((_, j) => j !== i) });
                      }}
                    >
                      {sole ? "Clear" : (<><Trash2 size={14} aria-hidden="true" /> Remove</>)}
                    </button>
                  </div>
                  <input className="search-input" aria-label={`Bank account ${i + 1} name`} placeholder="Bank name (optional)" value={b.bankName} onChange={(e) => {
                    const banks = investorForm.banks.slice();
                    banks[i] = { ...b, bankName: e.target.value };
                    setInvestorForm({ ...investorForm, banks });
                  }} />
                  <input className="search-input" aria-describedby={b.maskedAccount && !isBlankBankMask(b.maskedAccount) ? `saved-help-bank-${i}` : undefined} aria-label={`Bank account ${i + 1} number`} placeholder={b.maskedAccount && !isBlankBankMask(b.maskedAccount) ? savedIdDisplay(b.maskedAccount, "bank").placeholder : "Account number (optional, 9 to 18 digits)"} value={b.account} onChange={(e) => {
                    const banks = investorForm.banks.slice();
                    banks[i] = { ...b, account: e.target.value };
                    setInvestorForm({ ...investorForm, banks });
                  }} />
                  {b.maskedAccount && !isBlankBankMask(b.maskedAccount) && (
                    <div id={`saved-help-bank-${i}`} className="field-helper">{savedIdDisplay(b.maskedAccount, "bank").helper}</div>
                  )}
                  {(() => {
                    const bc = checkBankAccount(b.account);
                    if (bc.kind === "invalid") return <div className="field-error" role="alert">{bc.error}</div>;
                    if (bc.kind !== "warning") return null;
                    const confirmed = bankWarningConfirmed[b.id] === normaliseBankAccountInput(b.account);
                    return (
                      <div className="field-warning" role="alert">
                        <div>{bc.warning}</div>
                        {confirmed ? (
                          <div style={{ fontWeight: 600 }}>Confirmed. Tap "Save investor" to save.</div>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => {
                              setBankWarningConfirmed({ ...bankWarningConfirmed, [b.id]: normaliseBankAccountInput(b.account) });
                              setInvestorFormError(null);
                            }}
                          >
                            Confirm: save this account anyway
                          </button>
                        )}
                      </div>
                    );
                  })()}
                </div>
              );
            })}
            <button className="btn btn-sm" onClick={() => setInvestorForm({ ...investorForm, banks: [...investorForm.banks, { id: newId("BK"), bankName: "", account: "", maskedAccount: "" }] })}>Add bank account</button>
            {ipos.length > 0 && (
              <div className="eligibility-block">
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                  <div className="field-label" style={{ margin: 0 }}>Special quota eligibility (optional)</div>
                  {ipos.length > 0 && (
                    <button type="button" className="btn btn-sm" onClick={() => setShowAllEligibility((v) => !v)}>
                      {showAllEligibility ? "Show fewer" : `Show all (${ipos.length})`}
                    </button>
                  )}
                </div>
                {(["shareholder", "employee", "policyholder"] as const).map((q) => {
                  const key = q === "shareholder" ? "shareholderIpos" : q === "employee" ? "employeeIpos" : "policyholderIpos";
                  const selected = investorForm[key];
                  const visible = showAllEligibility
                    ? ipos
                    : ipos.filter((ipo) => ipo.status === "open" || ipo.quotas[q].enabled || selected.includes(ipo.id));
                  return (
                    <div key={q}>
                      <div className="field-label">{q[0]!.toUpperCase() + q.slice(1)} eligibility{selected.length > 0 ? ` (${selected.length} selected)` : ""}</div>
                      {visible.length === 0 ? (
                        <div style={{ fontSize: 12, color: "#64748B" }}>No open IPOs. Tap "Show all" to pick an older IPO.</div>
                      ) : (
                        <div className="pill-row pill-row-wrap">
                          {visible.map((ipo) => {
                            const on = selected.includes(ipo.id);
                            return (
                              <button key={ipo.id} type="button" className={`pill ${on ? "active" : ""}`} onClick={() => {
                                const next = on ? selected.filter((x) => x !== ipo.id) : [...selected, ipo.id];
                                setInvestorForm({ ...investorForm, [key]: next });
                              }}>{ipo.name}</button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
            {investorFormError && <div className="inline-error" role="alert">{investorFormError}</div>}
            <button className="btn btn-primary" onClick={() => void saveInvestorForm()}>{investorSaveProblem(investorForm) ?? "Save investor"}</button>
            <button className="btn" onClick={closeInvestorForm}>Cancel</button>
          </div>
        </div>
      )}

      {ipoForm && (
        <div className="sheet-backdrop" onClick={() => setIpoForm(null)}>
          <div className="sheet-panel form-stack" onClick={(e) => e.stopPropagation()}>
            <div className="sheet-title">{ipoForm.id ? "Edit IPO terms & timeline" : "Add IPO"}</div>
            <label className="field-label">IPO name</label>
            <input className="search-input" value={ipoForm.name} onChange={(e) => setIpoForm({ ...ipoForm, name: e.target.value })} />
            <div className="pill-row">
              {(["mainboard", "sme"] as const).map((b) => (
                <button key={b} className={`pill ${ipoForm.board === b ? "active" : ""}`} onClick={() => setIpoForm({ ...ipoForm, board: b })}>{b.toUpperCase()}</button>
              ))}
            </div>
            <div className="form-grid-2">
              <label className="field-label">Open<input type="date" className="search-input" value={ipoForm.openDate} onChange={(e) => setIpoForm({ ...ipoForm, openDate: e.target.value })} /></label>
              <label className="field-label">Close<input type="date" className="search-input" value={ipoForm.closeDate} onChange={(e) => setIpoForm({ ...ipoForm, closeDate: e.target.value })} /></label>
              <label className="field-label">Allotment<input type="date" className="search-input" value={ipoForm.allotmentDate} onChange={(e) => setIpoForm({ ...ipoForm, allotmentDate: e.target.value })} /></label>
              <label className="field-label">Listing<input type="date" className="search-input" value={ipoForm.listingDate} onChange={(e) => setIpoForm({ ...ipoForm, listingDate: e.target.value })} /></label>
            </div>
            <label className="field-label">ASBA unlock (IST)</label>
            <input type="datetime-local" className="search-input" value={ipoForm.unlockLocal} onChange={(e) => setIpoForm({ ...ipoForm, unlockLocal: e.target.value })} />
            <div className="form-grid-2">
              <label className="field-label">Lower band ₹<input className="search-input" value={ipoForm.lowerRs} onChange={(e) => setIpoForm({ ...ipoForm, lowerRs: e.target.value })} /></label>
              <label className="field-label">Upper band ₹<input className="search-input" value={ipoForm.upperRs} onChange={(e) => setIpoForm({ ...ipoForm, upperRs: e.target.value })} /></label>
              <label className="field-label">Lot size<input className="search-input" value={ipoForm.lotSize} onChange={(e) => setIpoForm({ ...ipoForm, lotSize: e.target.value })} /></label>
              <label className="field-label">Final price ₹ (defaults to upper band)<input className="search-input" value={ipoForm.finalRs} placeholder={ipoForm.upperRs ? `Upper band (₹${ipoForm.upperRs})` : "Upper band"} onChange={(e) => setIpoForm({ ...ipoForm, finalRs: e.target.value })} /></label>
            </div>
            <label className="field-label">Registrar</label>
            <input className="search-input" value={ipoForm.registrar} onChange={(e) => setIpoForm({ ...ipoForm, registrar: e.target.value })} />
            <div className="field-label">Reserved quotas</div>
            {(["shareholder", "employee", "policyholder"] as const).map((q) => (
              <label key={q} className="check-line">
                <input type="checkbox" checked={ipoForm[q]} onChange={(e) => setIpoForm({ ...ipoForm, [q]: e.target.checked })} />
                {q[0]!.toUpperCase() + q.slice(1)}
                <input className="search-input quota-discount-input" value={q === "employee" ? ipoForm.employeeDiscRs : q === "shareholder" ? ipoForm.shareholderDiscRs : ipoForm.policyholderDiscRs} onChange={(e) => setIpoForm({ ...ipoForm, [q === "employee" ? "employeeDiscRs" : q === "shareholder" ? "shareholderDiscRs" : "policyholderDiscRs"]: e.target.value })} placeholder="Discount ₹" />
              </label>
            ))}
            {ipoFormError && <div className="inline-error" role="alert">{ipoFormError}</div>}
            <button className="btn btn-primary" onClick={saveIpoForm}>Save IPO terms</button>
            <button className="btn" onClick={() => setIpoForm(null)}>Cancel</button>
          </div>
        </div>
      )}

      {blockAppId && (() => {
        const app = engine.applications.get(blockAppId);
        if (!app) return null;
        return (
          <div className="sheet-backdrop" onClick={() => setBlockAppId(null)}>
            <div className="sheet-panel form-stack" onClick={(e) => e.stopPropagation()}>
              <div className="sheet-title">Confirm bank block</div>
              <div style={{ fontSize: 13, color: "#475569" }}>{app.snapshot.investorFullName} · {app.snapshot.ipoName} · {formatINR(app.snapshot.appliedAmountPaisa)}</div>
              <label className="field-label">Bank reference</label>
              <input className="search-input" value={blockRef} onChange={(e) => setBlockRef(e.target.value)} placeholder="Bank SMS / mandate reference" />
              <label className="field-label">Bank date</label>
              <input type="date" className="search-input" value={blockDate} onChange={(e) => setBlockDate(e.target.value)} />
              {blockError && <div className="inline-error" role="alert">{blockError}</div>}
              <button className="btn btn-primary" onClick={() => {
                if (guardVaultLockedForEdits()) return;
                try {
                  confirmBankBlock(app.id, blockRef, blockDate);
                  setBlockAppId(null);
                  commitLocalMutation();
                  notify("Bank block confirmed");
                } catch (err) {
                  setBlockError(err instanceof Error ? err.message : "Could not confirm bank block");
                }
              }}>Save BLOCK_CONFIRMED</button>
              <button className="btn" onClick={() => setBlockAppId(null)}>Cancel</button>
            </div>
          </div>
        );
      })()}

      {manualAllotAppId && (
        <div className="sheet-backdrop" onClick={closeManualAllotment}>
          <div className="sheet-panel form-stack" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Manual allotment entry">
            <div className="sheet-title">Manual allotment entry</div>
            {(() => {
              const app = engine.applications.get(manualAllotAppId);
              return app ? (
                <div style={{ fontSize: 12, color: "#64748B" }}>
                  {app.snapshot.investorFullName} · {app.category.toUpperCase()} · Applied {app.snapshot.sharesApplied} shares · currently {formatAllotmentLabel(app.allotmentStatus)}
                </div>
              ) : null;
            })()}
            <div className="pill-row pill-row-wrap">
              {(["allotted", "partial", "not_allotted"] as AllotmentStatus[]).map((st) => (
                <button key={st} type="button" className={`pill ${manualAllotStatus === st ? "active" : ""}`} onClick={() => { setManualAllotStatus(st); setManualAllotError(null); }}>{formatAllotmentLabel(st)}</button>
              ))}
            </div>
            <label className="field-label">Allotted shares</label>
            <input
              className="search-input"
              aria-label="Allotted shares"
              inputMode="numeric"
              value={manualAllotStatus === "not_allotted" ? "0" : manualAllotShares}
              disabled={manualAllotStatus === "not_allotted"}
              onChange={(e) => { setManualAllotShares(e.target.value); setManualAllotError(null); }}
            />
            {manualAllotStatus === "not_allotted" && (
              <div style={{ fontSize: 12, color: "#64748B" }}>Not allotted always records 0 shares.</div>
            )}
            {manualAllotError && <div className="inline-error" role="alert">{manualAllotError}</div>}
            <button className="btn btn-primary" onClick={recordManualAllotment}>Save allotment</button>
            <button className="btn" onClick={closeManualAllotment}>Cancel</button>
          </div>
        </div>
      )}
    </>
  );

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
        <button className="nav-btn" onClick={() => lockVaultAndWipeMemory("autolock", true)}>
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
                title="Encrypted Backup, Cloud Sync & Auto-Lock"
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

        {localPersistWarning && (
          <div className="content" style={{ paddingBottom: 0 }}><div className="inline-error" role="alert">{localPersistWarning}</div></div>
        )}
        {proposedTimelineChanges.length > 0 && (
          <div className="content" style={{ paddingBottom: 0 }}>
            <div className="card form-stack">
              <div style={{ fontSize: 14, fontWeight: 700 }}>Review proposed timeline changes ({proposedTimelineChanges.length})</div>
              {proposedTimelineChanges.map((c) => (
                <div key={c.ipoId} className="row-item">
                  <div className="row-left">
                    <div>
                      <div className="investor-name">{c.ipoName}</div>
                      <div style={{ fontSize: 12, color: "#64748B" }}>Unlock {c.current.asbaUnlockDatetime.slice(0, 16).replace("T", " ")} → {c.proposed.asbaUnlockDatetime.slice(0, 16).replace("T", " ")} IST</div>
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: 6 }}>
                    <button className="btn btn-sm btn-primary" onClick={() => applyProposedTimeline(c)}>Apply</button>
                    <button className="btn btn-sm" onClick={() => setProposedTimelineChanges((prev) => prev.filter((x) => x.ipoId !== c.ipoId))}>Dismiss</button>
                  </div>
                </div>
              ))}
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
                if (guardVaultLockedForEdits()) return;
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
                      dematId: effectiveDefaultDematId(inv),
                      bankId: effectiveDefaultBankId(inv),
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
                commitLocalMutation();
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
      {renderProductionSheets()}

      {checkerIpoId && engine.ipos.get(checkerIpoId) && !localRestoreNeeded && (
        <AllotmentCheckerSheet
          ipo={engine.ipos.get(checkerIpoId)!}
          investors={[...engine.investors.values()]}
          applications={[...engine.applications.values()]}
          panVault={engine.panVault}
          signedIn={Boolean(authUser)}
          hasPassphrase={syncPassphrase.length >= MIN_PASSPHRASE_LENGTH}
          minPassphraseLength={MIN_PASSPHRASE_LENGTH}
          defaultRememberOnDevice={rememberDevice}
          onChangeRememberOnDevice={updateRememberDevice}
          cachedResult={allotmentCacheByIpo[checkerIpoId] ?? null}
          onCacheResult={(res) =>
            setAllotmentCacheByIpo((prev) => ({
              ...prev,
              [res.ipoId]: res,
            }))
          }
          getIdToken={async () => {
            const token = await getFirebaseIdToken();
            if (!token) throw new Error("Sign in with Google first.");
            return token;
          }}
          onSignIn={handleGoogleSignIn}
          onSetVaultPassphrase={handleSetVaultPassphrase}
          onSaveSinglePan={handleSaveSinglePan}
          onRecoverV1Pans={handleRecoverV1Pans}
          onSaveRegistrarOverride={(ipoId, ov) => {
            if (guardVaultLockedForEdits()) return;
            engine.setIpoRegistrarOverride(ipoId, ov);
            commitLocalMutation();
          }}
          onApplyPreview={({ rows, runId, checkedAt, registrarLabel }) => {
            if (guardVaultLockedForEdits()) {
              return { appliedCount: 0, skippedCount: rows.length, errors: ["Vault is locked."] };
            }
            const res = applyAllotmentPreviewToEngine({
              engine,
              rows,
              runId,
              checkedAt,
              bankDate: todayDateStr(),
              registrarLabel,
            });
            if (res.appliedCount > 0) {
              commitLocalMutation();
              notify(`Applied ${res.appliedCount} verified allotment result(s)`);
            }
            const updatedIpo = engine.ipos.get(checkerIpoId);
            const nextFingerprint = updatedIpo
              ? computeAllotmentCacheFingerprint({
                  ipo: updatedIpo,
                  investors: [...engine.investors.values()],
                  applications: [...engine.applications.values()],
                  panVault: engine.panVault,
                })
              : undefined;
            return { ...res, nextFingerprint };
          }}
          onLogUnappliedApplication={(ipoId, investorId) => {
            const inv = engine.investors.get(investorId);
            setCheckerIpoId(null);
            setActiveIpoId(ipoId);
            setIpoSubTab("applications");
            if (inv) setSearch(inv.fullName);
          }}
          onClose={() => setCheckerIpoId(null)}
          abortRef={allotmentAbortRef}
        />
      )}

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
