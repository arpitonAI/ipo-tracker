import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  KeyRound,
  Lock,
  LogIn,
  RefreshCw,
  Search,
  Square,
  X,
} from "lucide-react";
import { isValidPan, normalizePan } from "../engine/hash";
import { checkPan, cleanPanInput } from "../engine/idFormats";
import { panDisplayText } from "../engine/investorRows";
import type {
  ApplicationRecord,
  InvestorAccount,
  IpoRecord,
  IpoRegistrarOverride,
  SupportedRegistrar,
} from "../engine/types";
import {
  callAllotmentWorker,
  computeIpoIdentity,
  detectWorkerRegistrar,
  isRegistrarOverrideValid,
  type WorkerCheckItem,
  type WorkerCompany,
  type WorkerIposResponse,
} from "../services/allotmentFeed";
import {
  buildAllotmentPreviewRows,
  canApplyAllotmentPreview,
  computeAllotmentCacheFingerprint,
  formatAllotmentRupees,
  formatCheckedAgeLabel,
  formatPanFreeAllotmentSummary,
  getManualPickShareOptions,
  resolveManualMultiBidPick,
  runAllotmentCheckBatch,
  shouldShowCheckRemainingPans,
  summarizeAllotmentRows,
  type AllotmentPreviewRow,
  type CheckerInvestorTarget,
  type CheckerScope,
} from "../services/allotmentRunner";

const REGISTRAR_SHORT: Record<SupportedRegistrar, string> = {
  mufg: "MUFG",
  kfintech: "KFintech",
  bigshare: "Bigshare",
};

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function formatShortAllotmentDate(isoDate: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate.trim());
  if (!m) return isoDate;
  const monthIdx = Number(m[2]) - 1;
  const day = Number(m[3]);
  if (monthIdx < 0 || monthIdx > 11 || !day) return isoDate;
  return `${day} ${MONTHS_SHORT[monthIdx]}`;
}

function formatShortCheckedTime(iso: string): string {
  if (!iso) return "";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return "";
  return dt.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", hour12: true });
}

const CATEGORY_LABEL: Record<ApplicationRecord["category"], string> = {
  retail: "RETAIL",
  snii: "sHNI",
  bnii: "bHNI",
  employee: "EMPLOYEE",
  shareholder: "SHAREHOLDER",
  policyholder: "POLICYHOLDER",
  sme_individual: "SME",
};

function formatCategoryBadge(category?: ApplicationRecord["category"]): string {
  if (!category) return "";
  return CATEGORY_LABEL[category] ?? category.toUpperCase();
}

export interface CachedIpoAllotmentResult {
  ipoId: string;
  registrar: SupportedRegistrar | "";
  selectedCompany: WorkerCompany | null;
  resultsByInvestorId: Record<string, WorkerCheckItem>;
  previewRows: AllotmentPreviewRow[];
  runId: string;
  checkedAt: string;
  scope: CheckerScope;
  fingerprint: string;
}

export interface AllotmentCheckerSheetProps {
  ipo: IpoRecord;
  investors: InvestorAccount[];
  applications: ApplicationRecord[];
  panVault: Map<string, string>;
  signedIn: boolean;
  hasPassphrase: boolean;
  minPassphraseLength: number;
  defaultRememberOnDevice?: boolean;
  onChangeRememberOnDevice?: (remember: boolean) => void;
  cachedResult?: CachedIpoAllotmentResult | null;
  onCacheResult?: (result: CachedIpoAllotmentResult) => void;
  getIdToken: () => Promise<string>;
  onSignIn: () => Promise<void>;
  onSetVaultPassphrase: (passphrase: string) => Promise<void>;
  onSaveSinglePan: (investorId: string, pan: string, opts?: { confirmMismatch?: boolean }) => Promise<void>;
  onRecoverV1Pans: (v1CloudPasscode?: string) => Promise<string>;
  onSaveRegistrarOverride: (ipoId: string, override: IpoRegistrarOverride | undefined) => void;
  onApplyPreview: (params: {
    rows: AllotmentPreviewRow[];
    runId: string;
    checkedAt: string;
    registrarLabel: string;
  }) => { appliedCount: number; skippedCount: number; errors: string[]; nextFingerprint?: string };
  onLogUnappliedApplication: (ipoId: string, investorId: string) => void;
  onClose: () => void;
  abortRef: React.MutableRefObject<AbortController | null>;
}

export const AllotmentCheckerSheet: React.FC<AllotmentCheckerSheetProps> = ({
  ipo,
  investors,
  applications,
  panVault,
  signedIn,
  hasPassphrase,
  minPassphraseLength,
  defaultRememberOnDevice = true,
  onChangeRememberOnDevice,
  cachedResult,
  onCacheResult,
  getIdToken,
  onSignIn,
  onSetVaultPassphrase,
  onSaveSinglePan,
  onRecoverV1Pans,
  onSaveRegistrarOverride,
  onApplyPreview,
  onLogUnappliedApplication,
  onClose,
  abortRef,
}) => {
  const validOverride = isRegistrarOverrideValid(ipo) ? ipo.registrarOverride : undefined;
  const detectedReg = detectWorkerRegistrar(ipo.registrar);
  const currentFingerprint = useMemo(
    () => computeAllotmentCacheFingerprint({ ipo, investors, applications, panVault }),
    [ipo, investors, applications, panVault]
  );
  const validInitialCache =
    cachedResult && cachedResult.previewRows.length > 0 && cachedResult.fingerprint === currentFingerprint
      ? cachedResult
      : null;
  const hasInitialCache = Boolean(validInitialCache);

  const [scope, setScope] = useState<CheckerScope>(validInitialCache?.scope ?? "all");
  const [registrar, setRegistrar] = useState<SupportedRegistrar | "">(
    validInitialCache?.registrar || validOverride?.registrar || detectedReg || ""
  );
  const [selectedCompany, setSelectedCompany] = useState<WorkerCompany | null>(
    validInitialCache?.selectedCompany ??
      (validOverride ? { id: validOverride.companyId, name: validOverride.companyName } : null)
  );
  const [availableCompanies, setAvailableCompanies] = useState<WorkerCompany[]>([]);
  const [companyPickerOpen, setCompanyPickerOpen] = useState(false);
  const [companySearch, setCompanySearch] = useState("");
  const [loadingCompanies, setLoadingCompanies] = useState(false);

  const [running, setRunning] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number }>({ done: 0, total: 0 });
  const [resultsByInvestorId, setResultsByInvestorId] = useState<Record<string, WorkerCheckItem>>(
    () => validInitialCache?.resultsByInvestorId ?? {}
  );
  const [previewRows, setPreviewRows] = useState<AllotmentPreviewRow[]>(
    () => validInitialCache?.previewRows ?? []
  );
  const [runId, setRunId] = useState<string>(() => validInitialCache?.runId ?? "");
  const [checkedAt, setCheckedAt] = useState<string>(() => validInitialCache?.checkedAt ?? "");
  const [resultFingerprint, setResultFingerprint] = useState<string>(
    () => validInitialCache?.fingerprint ?? ""
  );
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [noticeMsg, setNoticeMsg] = useState<string>("");
  const [errorMsg, setErrorMsg] = useState<string>("");
  const [didNotApplyExpanded, setDidNotApplyExpanded] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");

  // Single-step onboarding states
  const [newPassphrase, setNewPassphrase] = useState("");
  const [rememberOnDevice, setRememberOnDevice] = useState(defaultRememberOnDevice);
  const [passErr, setPassErr] = useState("");
  const [savePansExpanded, setSavePansExpanded] = useState(false);
  const [panDrafts, setPanDrafts] = useState<Record<string, string>>({});
  const [panMismatchPending, setPanMismatchPending] = useState<Record<string, boolean>>({});
  const [panRowError, setPanRowError] = useState<Record<string, string>>({});
  const [showV1Passcode, setShowV1Passcode] = useState(false);
  const [v1Passcode, setV1Passcode] = useState("");
  const [recoveryMsg, setRecoveryMsg] = useState("");
  const [busySetup, setBusySetup] = useState(false);

  // Skip auto-re-scrape on open when cached results are already available for this IPO
  const autoStartedRef = useRef(hasInitialCache);
  const sheetBodyRef = useRef<HTMLDivElement | null>(null);
  const copyReqIdRef = useRef(0);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setRememberOnDevice(defaultRememberOnDevice);
  }, [defaultRememberOnDevice]);

  useEffect(() => {
    if (!checkedAt) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, [checkedAt]);

  const pricePerSharePaisa = ipo.finalIssuePricePaisa ?? ipo.upperBandPaisa;

  const appsByInvestor = useMemo(() => {
    const map = new Map<string, ApplicationRecord[]>();
    for (const app of applications) {
      if (app.ipoId !== ipo.id) continue;
      const list = map.get(app.investorId);
      if (list) list.push(app);
      else map.set(app.investorId, [app]);
    }
    return map;
  }, [applications, ipo.id]);

  const sortedInvestors = useMemo(
    () => [...investors].sort((a, b) => a.fullName.localeCompare(b.fullName, "en", { sensitivity: "base" })),
    [investors]
  );

  const allSavedTargets = useMemo<CheckerInvestorTarget[]>(() => {
    const out: CheckerInvestorTarget[] = [];
    for (const inv of sortedInvestors) {
      const pan = panVault.get(inv.id);
      if (pan && isValidPan(pan)) {
        out.push({ investor: inv, pan, applications: appsByInvestor.get(inv.id) ?? [] });
      }
    }
    return out;
  }, [sortedInvestors, panVault, appsByInvestor]);

  const appliedSavedTargets = useMemo<CheckerInvestorTarget[]>(
    () => allSavedTargets.filter((t) => t.applications.length > 0),
    [allSavedTargets]
  );

  const missingPanInvestors = useMemo(
    () => sortedInvestors.filter((inv) => !panVault.has(inv.id)),
    [sortedInvestors, panVault]
  );

  const activeTargets = scope === "applied" ? appliedSavedTargets : allSavedTargets;

  const remainingUncheckedTargets = useMemo(
    () => allSavedTargets.filter((t) => !resultsByInvestorId[t.investor.id]),
    [allSavedTargets, resultsByInvestorId]
  );

  const onboardingStep: "signin" | "passphrase" | "no_pans" | null = !signedIn
    ? "signin"
    : !hasPassphrase
      ? "passphrase"
      : allSavedTargets.length === 0
        ? "no_pans"
        : null;

  const publishCache = (next: {
    registrar?: SupportedRegistrar | "";
    selectedCompany?: WorkerCompany | null;
    resultsByInvestorId: Record<string, WorkerCheckItem>;
    previewRows: AllotmentPreviewRow[];
    runId: string;
    checkedAt: string;
    scope?: CheckerScope;
    fingerprint?: string;
  }) => {
    onCacheResult?.({
      ipoId: ipo.id,
      registrar: next.registrar ?? registrar,
      selectedCompany: next.selectedCompany !== undefined ? next.selectedCompany : selectedCompany,
      resultsByInvestorId: next.resultsByInvestorId,
      previewRows: next.previewRows,
      runId: next.runId,
      checkedAt: next.checkedAt,
      scope: next.scope ?? scope,
      fingerprint: next.fingerprint ?? currentFingerprint,
    });
  };

  const stopActiveRun = () => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    setRunning(false);
    setRetrying(false);
  };

  useEffect(() => {
    return () => {
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, [abortRef]);

  const fetchRegistrarCompanies = async (
    reg: SupportedRegistrar,
    forceRefresh = false
  ): Promise<WorkerIposResponse | null> => {
    setLoadingCompanies(true);
    setErrorMsg("");
    try {
      const token = await getIdToken();
      const resp = (await callAllotmentWorker(
        "/api/ipos",
        {
          registrar: reg,
          ipoName: ipo.name,
          symbol: ipo.liveId || undefined,
          refresh: forceRefresh || undefined,
        },
        token
      )) as WorkerIposResponse;
      setAvailableCompanies(resp.availableCompanies);
      return resp;
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to load registrar IPO list.");
      return null;
    } finally {
      setLoadingCompanies(false);
    }
  };

  const executeCheck = async (params?: {
    overrideReg?: SupportedRegistrar;
    overrideCompany?: WorkerCompany | null;
    onlyInvestorIds?: Set<string>;
    targetsOverride?: CheckerInvestorTarget[];
    scopeOverride?: CheckerScope;
  }) => {
    const reg = params?.overrideReg ?? registrar;
    const effectiveScope = params?.scopeOverride ?? scope;
    const targetPool = params?.targetsOverride ?? activeTargets;
    if (!signedIn || !hasPassphrase) return;
    if (!reg) {
      setCompanyPickerOpen(true);
      setNoticeMsg("Select the IPO's registrar below to check allotments.");
      return;
    }

    const targets = params?.onlyInvestorIds
      ? targetPool.filter((t) => params.onlyInvestorIds!.has(t.investor.id))
      : targetPool;
    if (targets.length === 0) {
      setNoticeMsg(
        effectiveScope === "applied"
          ? "No saved PANs for applicants in this IPO. Switch to All PANs to check everyone."
          : "Add or import a PAN to start checking."
      );
      return;
    }

    stopActiveRun();
    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setRetrying(false);
    setErrorMsg("");
    setNoticeMsg("");

    let comp = params?.overrideCompany !== undefined ? params.overrideCompany : selectedCompany;
    let token = "";
    try {
      token = await getIdToken();
    } catch (err: unknown) {
      setRunning(false);
      setErrorMsg(err instanceof Error ? err.message : "Google sign-in token unavailable.");
      return;
    }

    if (!comp) {
      try {
        const iposResp = (await callAllotmentWorker(
          "/api/ipos",
          { registrar: reg, ipoName: ipo.name, symbol: ipo.liveId || undefined },
          token,
          { signal: controller.signal }
        )) as WorkerIposResponse;
        if (controller.signal.aborted) return;
        setAvailableCompanies(iposResp.availableCompanies);
        if (iposResp.matchedCompany) {
          comp = iposResp.matchedCompany;
          setSelectedCompany(comp);
          onSaveRegistrarOverride(ipo.id, {
            registrar: reg,
            companyId: comp.id,
            companyName: comp.name,
            ipoIdentity: computeIpoIdentity(ipo),
            source: "auto",
          });
        } else {
          setRunning(false);
          setCompanyPickerOpen(true);
          setNoticeMsg(
            iposResp.availableCompanies.length > 0
              ? `Pick "${ipo.name}" from the ${REGISTRAR_SHORT[reg]} list below.`
              : `No IPOs listed on ${REGISTRAR_SHORT[reg]} right now. Try another registrar.`
          );
          return;
        }
      } catch (err: unknown) {
        if (!controller.signal.aborted) {
          setRunning(false);
          setErrorMsg(err instanceof Error ? err.message : "Could not load registrar IPO list.");
        }
        return;
      }
    }

    const thisRunId = `run-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setRunId(thisRunId);
    const baseResults: Record<string, WorkerCheckItem> = params?.onlyInvestorIds
      ? { ...resultsByInvestorId }
      : {};
    if (!params?.onlyInvestorIds) {
      setResultsByInvestorId({});
      setPreviewRows([]);
    }
    setProgress({ done: 0, total: targets.length });

    const batchRes = await runAllotmentCheckBatch({
      registrar: reg,
      companyId: comp.id,
      companyName: comp.name,
      targets,
      firebaseIdToken: token,
      signal: controller.signal,
      onProgress: (p) => {
        if (controller.signal.aborted) return;
        const merged = { ...baseResults, ...p.resultsByInvestorId };
        setProgress({ done: p.completedInvestors, total: p.totalInvestors });
        setRetrying(p.retrying);
        setResultsByInvestorId(merged);
        setPreviewRows(buildAllotmentPreviewRows(targetPool, merged));
      },
    });

    if (controller.signal.aborted) {
      setRunning(false);
      setRetrying(false);
      setNoticeMsg("Check stopped. Partial results shown below.");
      return;
    }

    const effectiveOverride: IpoRegistrarOverride = {
      registrar: reg,
      companyId: comp.id,
      companyName: comp.name,
      ipoIdentity: computeIpoIdentity(ipo),
      source:
        ipo.registrarOverride?.registrar === reg && ipo.registrarOverride?.companyId === comp.id
          ? ipo.registrarOverride.source
          : "auto",
    };
    const runFingerprint = computeAllotmentCacheFingerprint({
      ipo: { ...ipo, registrarOverride: effectiveOverride },
      investors,
      applications,
      panVault,
    });

    const finalMerged = { ...baseResults, ...batchRes.resultsByInvestorId };
    const finalRows = buildAllotmentPreviewRows(targetPool, finalMerged);
    setResultsByInvestorId(finalMerged);
    setPreviewRows(finalRows);
    setCheckedAt(batchRes.checkedAt);
    setResultFingerprint(runFingerprint);
    setNowMs(Date.now());
    setRunning(false);
    setRetrying(false);

    publishCache({
      registrar: reg,
      selectedCompany: comp,
      resultsByInvestorId: finalMerged,
      previewRows: finalRows,
      runId: thisRunId,
      checkedAt: batchRes.checkedAt,
      scope: effectiveScope,
      fingerprint: runFingerprint,
    });

    // Surface any registrar Retry-After (>30s) or failure notice concisely
    const rateLimitMsg = Object.values(finalMerged).find(
      (item) => item.status === "rate_limited" && item.error
    )?.error;
    if (rateLimitMsg) {
      setNoticeMsg(rateLimitMsg);
    } else if (batchRes.failedInvestorIds.length > 0) {
      setNoticeMsg(`${batchRes.failedInvestorIds.length} PAN(s) could not be checked — tap Retry.`);
    }
  };

  // True one-tap auto-start as soon as prerequisites are met (skipped when cached results exist)
  useEffect(() => {
    if (autoStartedRef.current) return;
    if (onboardingStep === null && registrar && activeTargets.length > 0) {
      autoStartedRef.current = true;
      void executeCheck();
    } else if (onboardingStep === null && !registrar) {
      setCompanyPickerOpen(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onboardingStep, registrar, activeTargets.length]);

  const handleSelectRegistrar = async (reg: SupportedRegistrar) => {
    stopActiveRun();
    setRegistrar(reg);
    setSelectedCompany(null);
    setCompanyPickerOpen(true);
    if (signedIn) {
      const resp = await fetchRegistrarCompanies(reg, false);
      if (resp?.matchedCompany) {
        const matched = resp.matchedCompany;
        setSelectedCompany(matched);
        setCompanyPickerOpen(false);
        setNoticeMsg("");
        onSaveRegistrarOverride(ipo.id, {
          registrar: reg,
          companyId: matched.id,
          companyName: matched.name,
          ipoIdentity: computeIpoIdentity(ipo),
          source: "auto",
        });
        if (onboardingStep === null && activeTargets.length > 0) {
          void executeCheck({ overrideReg: reg, overrideCompany: matched });
        }
      }
    }
  };

  const handlePickCompany = (comp: WorkerCompany) => {
    if (!registrar) return;
    setSelectedCompany(comp);
    setCompanyPickerOpen(false);
    setNoticeMsg("");
    onSaveRegistrarOverride(ipo.id, {
      registrar,
      companyId: comp.id,
      companyName: comp.name,
      ipoIdentity: computeIpoIdentity(ipo),
      source: "manual",
    });
    if (onboardingStep === null && activeTargets.length > 0) {
      void executeCheck({ overrideReg: registrar, overrideCompany: comp });
    }
  };

  const failedInvestorIds = useMemo(() => {
    return activeTargets
      .filter((t) => {
        const r = resultsByInvestorId[t.investor.id];
        return r && (r.status === "error" || r.status === "rate_limited");
      })
      .map((t) => t.investor.id);
  }, [activeTargets, resultsByInvestorId]);

  const scopedRows = useMemo(
    () => (scope === "applied" ? previewRows.filter((r) => r.hasApplication) : previewRows),
    [previewRows, scope]
  );

  const counts = useMemo(() => summarizeAllotmentRows(scopedRows), [scopedRows]);

  const selectedCount = useMemo(
    () => previewRows.filter((r) => r.selected && r.applicationId && !r.needsManualPick).length,
    [previewRows]
  );

  const visibleMainRows = useMemo(
    () => scopedRows.filter((r) => r.group !== "did_not_apply"),
    [scopedRows]
  );
  const didNotApplyRows = useMemo(
    () => scopedRows.filter((r) => r.group === "did_not_apply"),
    [scopedRows]
  );

  const pendingTargets = useMemo(() => {
    if (!running) return [];
    const checkedIds = new Set(Object.keys(resultsByInvestorId));
    return activeTargets.filter((t) => !checkedIds.has(t.investor.id));
  }, [running, activeTargets, resultsByInvestorId]);

  const filteredCompanies = useMemo(() => {
    const q = companySearch.trim().toLowerCase();
    const list = [...availableCompanies].sort((a, b) => a.name.localeCompare(b.name));
    if (!q) return list;
    return list.filter((c) => c.name.toLowerCase().includes(q));
  }, [availableCompanies, companySearch]);

  const handleToggleRow = (rowKey: string) => {
    setPreviewRows((prev) =>
      prev.map((r) => (r.rowKey === rowKey && r.selectable ? { ...r, selected: !r.selected } : r))
    );
  };

  const rowsPerInvestor = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of previewRows) {
      map.set(r.investorId, (map.get(r.investorId) ?? 0) + 1);
    }
    return map;
  }, [previewRows]);

  const isDataStale = Boolean(
    previewRows.length > 0 && resultFingerprint && resultFingerprint !== currentFingerprint
  );

  const handleManualPick = (rowKey: string, allottedShares: number) => {
    const nextRows = previewRows.map((r) =>
      r.rowKey === rowKey ? resolveManualMultiBidPick(r, allottedShares) : r
    );
    setPreviewRows(nextRows);
    publishCache({
      resultsByInvestorId,
      previewRows: nextRows,
      runId,
      checkedAt,
      fingerprint: resultFingerprint || currentFingerprint,
    });
    const nextUnresolved = nextRows.find((r) => getManualPickShareOptions(r).length > 0);
    if (nextUnresolved && typeof requestAnimationFrame !== "undefined") {
      requestAnimationFrame(() => {
        const el = sheetBodyRef.current?.querySelector<HTMLButtonElement>(
          `[data-manual-pick-row="${nextUnresolved.rowKey}"] button`
        );
        if (el) {
          el.scrollIntoView({ behavior: "smooth", block: "nearest" });
          el.focus();
        }
      });
    }
  };

  const handleApply = () => {
    if (!canApplyAllotmentPreview({ running, selectedCount, stale: isDataStale })) return;
    const regLabel = registrar ? REGISTRAR_SHORT[registrar] : "Registrar";
    const res = onApplyPreview({
      rows: previewRows,
      runId: runId || `manual-${Date.now()}`,
      checkedAt: checkedAt || new Date().toISOString(),
      registrarLabel: regLabel,
    });
    if (res.errors.length > 0) {
      setErrorMsg(`Saved ${res.appliedCount}, ${res.errors.length} error(s): ${res.errors[0]}`);
    } else {
      setNoticeMsg(`Saved ${res.appliedCount} ${res.appliedCount === 1 ? "update" : "updates"} to Applications.`);
      const nextRows = previewRows.map((r) =>
        r.selected && r.applicationId && !r.needsManualPick
          ? { ...r, selected: false, selectable: false, protectedReason: "Saved ✓" }
          : r
      );
      const postApplyFingerprint = res.nextFingerprint ?? currentFingerprint;
      setPreviewRows(nextRows);
      setResultFingerprint(postApplyFingerprint);
      publishCache({
        resultsByInvestorId,
        previewRows: nextRows,
        runId,
        checkedAt,
        fingerprint: postApplyFingerprint,
      });
    }
  };

  const handleCopySummary = async () => {
    const reqId = ++copyReqIdRef.current;
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    const text = formatPanFreeAllotmentSummary({
      ipoName: ipo.name,
      rows: scopedRows,
      pricePerSharePaisa,
      checkedAt,
    });
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        try {
          ta.select();
          const ok = document.execCommand("copy");
          if (!ok) {
            throw new Error("Clipboard copy returned false");
          }
        } finally {
          ta.remove();
        }
      }
      if (copyReqIdRef.current !== reqId) return;
      setCopyState("copied");
      copyTimerRef.current = window.setTimeout(() => {
        if (copyReqIdRef.current === reqId) {
          setCopyState("idle");
          copyTimerRef.current = null;
        }
      }, 2000);
    } catch {
      if (copyReqIdRef.current !== reqId) return;
      setCopyState("failed");
      setNoticeMsg("Could not copy summary to clipboard.");
      copyTimerRef.current = window.setTimeout(() => {
        if (copyReqIdRef.current === reqId) {
          setCopyState("idle");
          copyTimerRef.current = null;
        }
      }, 2500);
    }
  };

  const handleCheckRemainingPans = () => {
    if (running || remainingUncheckedTargets.length === 0) return;
    const remainingIds = new Set(remainingUncheckedTargets.map((t) => t.investor.id));
    setScope("all");
    void executeCheck({
      onlyInvestorIds: remainingIds,
      targetsOverride: allSavedTargets,
      scopeOverride: "all",
    });
  };

  const renderRowStatusPill = (row: AllotmentPreviewRow) => {
    if (row.group === "allotted") {
      const valueText = formatAllotmentRupees(
        row.allottedShares,
        pricePerSharePaisa,
        row.discountPerSharePaisa ?? 0
      );
      return (
        <span className="narada-status-pill pill-allotted">
          Allotted
          {row.allottedShares > 0 ? ` · ${row.allottedShares} sh` : ""}
          {valueText ? ` · ${valueText}` : ""}
        </span>
      );
    }
    if (row.group === "not_allotted") {
      return <span className="narada-status-pill pill-not-allotted">Not Allotted</span>;
    }
    if (row.group === "verification_required") {
      return <span className="narada-status-pill pill-verify">Verify</span>;
    }
    if (row.group === "error") {
      return <span className="narada-status-pill pill-error">Failed</span>;
    }
    return <span className="narada-status-pill pill-muted">Not Applied</span>;
  };

  const renderRowSubDetail = (row: AllotmentPreviewRow): string | null => {
    if (row.protectedReason) return row.protectedReason;
    const parts: string[] = [];
    if (row.group === "verification_required") {
      parts.push(row.needsManualPick ? "Multiple bids — pick shares" : row.error || "Applied — verify with registrar");
    } else if (row.group === "error") {
      parts.push(row.error || "Registrar check failed — retry");
    } else if (row.group === "allotted" && !row.hasApplication) {
      parts.push("Not logged in Applications");
    }
    if (row.hasApplication && row.isDraft) {
      parts.push("Draft — saving marks submitted");
    }
    return parts.length > 0 ? parts.join(" · ") : null;
  };

  const handleSavePassphrase = async () => {
    if (newPassphrase.length < minPassphraseLength) {
      setPassErr(`Enter at least ${minPassphraseLength} characters.`);
      return;
    }
    setBusySetup(true);
    setPassErr("");
    try {
      onChangeRememberOnDevice?.(rememberOnDevice);
      await onSetVaultPassphrase(newPassphrase);
      setNewPassphrase("");
    } catch (err: unknown) {
      setPassErr(err instanceof Error ? err.message : "Could not save password.");
    } finally {
      setBusySetup(false);
    }
  };

  const renderQuickAddPans = () => (
    <div className="narada-subcard">
      <div style={{ fontSize: 13, fontWeight: 700, color: "#0F172A" }}>Add investor PAN</div>
      {missingPanInvestors.length === 0 ? (
        <div style={{ fontSize: 12, color: "#64748B" }}>
          Add an investor in the Investors tab first, then enter their PAN here.
        </div>
      ) : (
        missingPanInvestors.map((inv) => {
          const val = panDrafts[inv.id] ?? "";
          return (
            <div key={inv.id} className="pan-entry-row">
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 12, fontWeight: 600, color: "#0F172A" }}>{inv.fullName}</div>
                <input
                  type="text"
                  className="search-input"
                  value={val}
                  maxLength={20}
                  autoCapitalize="characters"
                  aria-label={`PAN for ${inv.fullName}`}
                  placeholder={panDisplayText(inv.maskedPan) === "No PAN saved" ? "No PAN saved" : inv.maskedPan}
                  onChange={(e) => {
                    // Pass 3 A: errors and warnings belong to the PAN that was checked; editing clears both.
                    setPanMismatchPending((prev) => ({ ...prev, [inv.id]: false }));
                    setPanRowError((prev) => ({ ...prev, [inv.id]: "" }));
                    setPanDrafts((prev) => ({ ...prev, [inv.id]: cleanPanInput(e.target.value) }));
                  }}
                  style={{ marginTop: 4 }}
                />
              </div>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                style={{ alignSelf: "flex-end" }}
                disabled={!isValidPan(val) || busySetup}
                onClick={async () => {
                  setBusySetup(true);
                  setErrorMsg("");
                  setPanRowError((prev) => ({ ...prev, [inv.id]: "" }));
                  try {
                    await onSaveSinglePan(inv.id, normalizePan(val));
                    setPanDrafts((prev) => {
                      const next = { ...prev };
                      delete next[inv.id];
                      return next;
                    });
                    setPanMismatchPending((prev) => ({ ...prev, [inv.id]: false }));
                  } catch (err: unknown) {
                    const msg = err instanceof Error ? err.message : "Failed to save PAN.";
                    if (msg.startsWith("PAN_ENTITY_MISMATCH: ")) {
                      setPanMismatchPending((prev) => ({ ...prev, [inv.id]: true }));
                      setPanRowError((prev) => ({ ...prev, [inv.id]: msg.slice("PAN_ENTITY_MISMATCH: ".length) }));
                    } else {
                      if (!msg.startsWith("PAN_ENTITY_MISMATCH: ")) {
                        setPanMismatchPending((prev) => ({ ...prev, [inv.id]: false }));
                      }
                      setPanRowError((prev) => ({ ...prev, [inv.id]: msg }));
                    }
                  } finally {
                    setBusySetup(false);
                  }
                }}
              >
                Save
              </button>
            </div>
            {(() => {
              const pc = checkPan(val, inv.entityType);
              if (pc.kind === "invalid") return <div className="field-error" role="alert">{pc.error}</div>;
              if (panRowError[inv.id] && panMismatchPending[inv.id]) {
                return (
                  <div className="field-warning" role="alert">
                    <div>{panRowError[inv.id]}</div>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busySetup}
                      onClick={async () => {
                        setBusySetup(true);
                        try {
                          await onSaveSinglePan(inv.id, normalizePan(val), { confirmMismatch: true });
                          setPanDrafts((prev) => {
                            const next = { ...prev };
                            delete next[inv.id];
                            return next;
                          });
                          setPanMismatchPending((prev) => ({ ...prev, [inv.id]: false }));
                          setPanRowError((prev) => ({ ...prev, [inv.id]: "" }));
                        } catch (err: unknown) {
                          const msg = err instanceof Error ? err.message : "Failed to save PAN.";
                          if (!msg.startsWith("PAN_ENTITY_MISMATCH: ")) {
                            setPanMismatchPending((prev) => ({ ...prev, [inv.id]: false }));
                          }
                          setPanRowError((prev) => ({ ...prev, [inv.id]: msg }));
                        } finally {
                          setBusySetup(false);
                        }
                      }}
                    >
                      Confirm: save this PAN anyway
                    </button>
                  </div>
                );
              }
              if (panRowError[inv.id]) return <div className="field-error" role="alert">{panRowError[inv.id]}</div>;
              if (pc.kind === "valid" && pc.mismatchWarning) return <div className="field-warning">{pc.mismatchWarning}</div>;
              return null;
            })()}
            </div>
          );
        })
      )}
    </div>
  );

  const canSaveNow = canApplyAllotmentPreview({ running, selectedCount, stale: isDataStale });
  const checkedAge = formatCheckedAgeLabel(checkedAt, nowMs);
  const checkedTimeLabel = checkedAge.label || (checkedAt ? `Checked ${formatShortCheckedTime(checkedAt)}` : "");

  return (
    <div className="narada-backdrop" role="dialog" aria-modal="true" aria-label="Check Allotment">
      <div className="narada-sheet">
        {/* Clean Minimal Header */}
        <div className="narada-header">
          <div style={{ minWidth: 0, flex: 1 }}>
            <div className="narada-header-title">{ipo.name}</div>
            <div className="narada-header-sub">
              Allotment {formatShortAllotmentDate(ipo.allotmentDate)}
              {checkedTimeLabel ? ` · ${checkedTimeLabel}` : ""}
              {isDataStale ? (
                <span className="narada-stale-pill"> · Stale (refresh to save)</span>
              ) : checkedAge.isOld ? (
                <span className="narada-age-pill"> · Refresh recommended</span>
              ) : null}
            </div>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              stopActiveRun();
              onClose();
            }}
            aria-label="Close allotment checker"
          >
            <X size={16} />
          </button>
        </div>

        {/* Body */}
        <div className="narada-body" ref={sheetBodyRef}>
          {/* SINGLE-STEP ONBOARDING (never stacked, never shows disabled Check 0 / Apply 0) */}
          {onboardingStep === "signin" && (
            <div className="narada-onboard-card">
              <div className="narada-onboard-icon">
                <LogIn size={22} color="#0F172A" />
              </div>
              <div className="narada-onboard-title">Sign in with Google to check allotments</div>
              <div className="narada-onboard-sub">
                Checks all your saved PANs directly with the IPO registrar in one tap.
              </div>
              <button
                type="button"
                className="btn btn-primary narada-onboard-btn"
                onClick={() => void onSignIn()}
              >
                <LogIn size={15} /> Sign in with Google
              </button>
            </div>
          )}

          {onboardingStep === "passphrase" && (
            <div className="narada-onboard-card">
              <div className="narada-onboard-icon">
                <Lock size={22} color="#0F172A" />
              </div>
              <div className="narada-onboard-title">Set a one-time lock password</div>
              <div className="narada-onboard-sub">
                Protects your saved PANs in cloud backup. Remembered automatically on this device.
              </div>
              <div className="form-stack" style={{ width: "100%", textAlign: "left", marginTop: 4 }}>
                <input
                  type="password"
                  className="search-input"
                  autoComplete="new-password"
                  value={newPassphrase}
                  onChange={(e) => {
                    setNewPassphrase(e.target.value);
                    setPassErr("");
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !busySetup) void handleSavePassphrase();
                  }}
                  placeholder={`Create password (${minPassphraseLength}+ chars)`}
                />
                <label className="check-line" style={{ fontSize: 13, color: "#334155", cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={rememberOnDevice}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setRememberOnDevice(next);
                      onChangeRememberOnDevice?.(next);
                    }}
                    style={{ width: 16, height: 16, accentColor: "#0D9488" }}
                  />
                  Remember on this device
                </label>
                {passErr && <div className="inline-error" role="alert">{passErr}</div>}
                <button
                  type="button"
                  className="btn btn-primary narada-onboard-btn"
                  disabled={busySetup}
                  onClick={() => void handleSavePassphrase()}
                >
                  {busySetup ? "Saving…" : "Save & Continue"}
                </button>
              </div>
            </div>
          )}

          {onboardingStep === "no_pans" && (
            <div className="narada-onboard-card">
              <div className="narada-onboard-icon">
                <KeyRound size={22} color="#0F172A" />
              </div>
              <div className="narada-onboard-title">No saved PANs yet</div>
              <div className="narada-onboard-sub">
                Import your saved PANs from v1 or add an investor PAN to check in one tap.
              </div>
              <div className="form-stack" style={{ width: "100%", marginTop: 4 }}>
                <button
                  type="button"
                  className="btn btn-primary narada-onboard-btn"
                  disabled={busySetup}
                  onClick={async () => {
                    setBusySetup(true);
                    setRecoveryMsg("");
                    setErrorMsg("");
                    try {
                      const msg = await onRecoverV1Pans(v1Passcode.trim() || undefined);
                      setRecoveryMsg(msg);
                    } catch (err: unknown) {
                      setRecoveryMsg(err instanceof Error ? err.message : "Could not import PANs.");
                    } finally {
                      setBusySetup(false);
                    }
                  }}
                >
                  {busySetup ? "Importing…" : "Import PANs from v1"}
                </button>
                <button
                  type="button"
                  className="btn narada-onboard-btn"
                  onClick={() => setSavePansExpanded((s) => !s)}
                >
                  Add Investor PAN
                </button>
                <button
                  type="button"
                  className="narada-link-btn"
                  onClick={() => setShowV1Passcode((s) => !s)}
                >
                  {showV1Passcode ? "Hide v1 sync passcode" : "Have a v1 sync passcode?"}
                </button>
                {showV1Passcode && (
                  <input
                    type="password"
                    className="search-input"
                    value={v1Passcode}
                    onChange={(e) => setV1Passcode(e.target.value)}
                    placeholder="Optional v1 cloud passcode"
                  />
                )}
                {recoveryMsg && (
                  <div style={{ fontSize: 12, color: "#0F766E", textAlign: "center" }}>{recoveryMsg}</div>
                )}
                {errorMsg && <div className="inline-error" role="alert">{errorMsg}</div>}
              </div>
              {savePansExpanded && <div style={{ width: "100%", marginTop: 6 }}>{renderQuickAddPans()}</div>}
            </div>
          )}

          {/* ACTIVE / RESULTS VIEW (Narada Experience) */}
          {onboardingStep === null && (
            <>
              {/* Compact Top Bar: Quiet Registrar Badge + Copy / Retry / Refresh / Stop */}
              <div className="narada-topbar">
                <button
                  type="button"
                  className="narada-reg-trigger"
                  onClick={() => {
                    const next = !companyPickerOpen;
                    setCompanyPickerOpen(next);
                    if (next && registrar && availableCompanies.length === 0) {
                      void fetchRegistrarCompanies(registrar, false);
                    }
                  }}
                >
                  <span className="narada-reg-label">
                    {registrar ? REGISTRAR_SHORT[registrar] : "Pick registrar"}
                    {selectedCompany ? ` · ${selectedCompany.name}` : ""}
                  </span>
                  <span className="narada-reg-change">Change</span>
                </button>

                <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
                  {running ? (
                    <button type="button" className="btn btn-sm" onClick={stopActiveRun}>
                      <Square size={12} /> Stop
                    </button>
                  ) : (
                    <>
                      {scopedRows.length > 0 && (
                        <button
                          type="button"
                          className={`btn btn-sm narada-copy-btn ${copyState === "failed" ? "copy-failed" : ""}`}
                          onClick={() => void handleCopySummary()}
                          title="Copy PAN-free summary for WhatsApp"
                        >
                          {copyState === "copied" ? <Check size={13} /> : <Copy size={13} />}
                          {copyState === "copied" ? "Copied" : copyState === "failed" ? "Copy failed" : "Copy"}
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void executeCheck()}
                        disabled={activeTargets.length === 0}
                      >
                        <RefreshCw size={13} /> Refresh
                      </button>
                    </>
                  )}
                </div>
              </div>

              {/* Expandable Registrar & Company Picker (only when tapped or auto-match failed) */}
              {companyPickerOpen && (
                <div className="narada-subcard">
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    {(["mufg", "kfintech", "bigshare"] as SupportedRegistrar[]).map((reg) => (
                      <button
                        key={reg}
                        type="button"
                        className={`pill ${registrar === reg ? "active" : ""}`}
                        onClick={() => void handleSelectRegistrar(reg)}
                      >
                        {REGISTRAR_SHORT[reg]}
                      </button>
                    ))}
                  </div>
                  {registrar && (
                    <>
                      <div style={{ display: "flex", gap: 6 }}>
                        <div style={{ position: "relative", flex: 1 }}>
                          <Search
                            size={13}
                            color="#94A3B8"
                            style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)" }}
                          />
                          <input
                            type="text"
                            className="search-input"
                            style={{ paddingLeft: 30 }}
                            placeholder={`Search ${REGISTRAR_SHORT[registrar]} IPOs…`}
                            value={companySearch}
                            onChange={(e) => setCompanySearch(e.target.value)}
                          />
                        </div>
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={loadingCompanies}
                          onClick={() => void fetchRegistrarCompanies(registrar, true)}
                          aria-label="Reload IPO list"
                        >
                          <RefreshCw size={13} />
                        </button>
                      </div>
                      <div className="narada-company-list">
                        {loadingCompanies ? (
                          <div style={{ padding: 10, fontSize: 12, color: "#64748B" }}>
                            Loading {REGISTRAR_SHORT[registrar]} list…
                          </div>
                        ) : filteredCompanies.length === 0 ? (
                          <div style={{ padding: 10, fontSize: 12, color: "#64748B" }}>
                            No matching IPOs on {REGISTRAR_SHORT[registrar]}.
                          </div>
                        ) : (
                          filteredCompanies.map((comp) => (
                            <button
                              key={comp.id}
                              type="button"
                              className={`narada-company-item ${selectedCompany?.id === comp.id ? "selected" : ""}`}
                              onClick={() => handlePickCompany(comp)}
                            >
                              {comp.name}
                            </button>
                          ))
                        )}
                      </div>
                    </>
                  )}
                </div>
              )}

              {/* Complete Reconciling Narada-Style Summary Strip */}
              <div className="narada-summary-strip" aria-label="Allotment summary counts">
                <div className="narada-stat-pill stat-allotted">
                  <span className="narada-stat-num">{counts.allotted}</span>
                  <span className="narada-stat-lbl">Allotted</span>
                </div>
                <div className="narada-stat-pill stat-not-allotted">
                  <span className="narada-stat-num">{counts.notAllotted}</span>
                  <span className="narada-stat-lbl">Not Allotted</span>
                </div>
                {counts.verification > 0 && (
                  <div className="narada-stat-pill stat-verify">
                    <span className="narada-stat-num">{counts.verification}</span>
                    <span className="narada-stat-lbl">Verify</span>
                  </div>
                )}
                {counts.error > 0 && (
                  <div className="narada-stat-pill stat-error">
                    <span className="narada-stat-num">{counts.error}</span>
                    <span className="narada-stat-lbl">Failed</span>
                  </div>
                )}
                {running ? (
                  <div className="narada-stat-pill stat-checking">
                    <span className="narada-stat-num">
                      {progress.done}/{progress.total || activeTargets.length}
                    </span>
                    <span className="narada-stat-lbl">{retrying ? "Retrying…" : "Checking…"}</span>
                  </div>
                ) : (
                  (scope === "all" || counts.didNotApply > 0) && (
                    <div className="narada-stat-pill stat-muted">
                      <span className="narada-stat-num">{counts.didNotApply}</span>
                      <span className="narada-stat-lbl">Not Applied</span>
                    </div>
                  )
                )}
              </div>

              {/* Compact Scope Toggle + Quiet Missing PAN link */}
              <div className="narada-scope-row">
                <div className="segmented">
                  <button
                    type="button"
                    className={`seg-btn ${scope === "all" ? "active" : ""}`}
                    onClick={() => setScope("all")}
                  >
                    All PANs ({allSavedTargets.length})
                  </button>
                  <button
                    type="button"
                    className={`seg-btn ${scope === "applied" ? "active" : ""}`}
                    onClick={() => setScope("applied")}
                  >
                    Applied ({appliedSavedTargets.length})
                  </button>
                </div>
                {missingPanInvestors.length > 0 && (
                  <button
                    type="button"
                    className="narada-link-btn"
                    onClick={() => setSavePansExpanded((s) => !s)}
                  >
                    + {missingPanInvestors.length} missing PAN
                  </button>
                )}
              </div>

              {/* Stale cache warning if underlying investors/applications/discounts changed */}
              {isDataStale && !running && (
                <div className="narada-stale-banner" role="status">
                  Investors or applications changed since last check — tap Refresh before saving.
                </div>
              )}

              {/* 1-tap expansion whenever unchecked saved PANs remain (visible in both Applied and All PANs) */}
              {shouldShowCheckRemainingPans({
                previewRowsCount: previewRows.length,
                running,
                remainingUncheckedCount: remainingUncheckedTargets.length,
              }) && (
                <button
                  type="button"
                  className="btn btn-sm narada-remaining-btn"
                  onClick={handleCheckRemainingPans}
                >
                  Check remaining {remainingUncheckedTargets.length}{" "}
                  {remainingUncheckedTargets.length === 1 ? "PAN" : "PANs"}
                </button>
              )}

              {savePansExpanded && renderQuickAddPans()}

              {/* Concise Error / Notice Banner (only when needed) */}
              {errorMsg && (
                <div className="inline-error" role="alert">
                  {errorMsg}
                </div>
              )}
              {!errorMsg && (noticeMsg || (failedInvestorIds.length > 0 && !running)) && (
                <div className="narada-notice">
                  <span>
                    {noticeMsg ||
                      `${failedInvestorIds.length} PAN(s) could not be checked — tap Retry.`}
                  </span>
                  {failedInvestorIds.length > 0 && !running && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void executeCheck({ onlyInvestorIds: new Set(failedInvestorIds) })}
                    >
                      Retry ({failedInvestorIds.length})
                    </button>
                  )}
                </div>
              )}

              {/* Clean Scannable 1-Row-Per-Investor List */}
              {(visibleMainRows.length > 0 || pendingTargets.length > 0) && (
                <div className="narada-list">
                  {visibleMainRows.map((row) => {
                    const subDetail = renderRowSubDetail(row);
                    const manualShareChoices = getManualPickShareOptions(row);
                    const showCategory =
                      Boolean(row.category) &&
                      ((rowsPerInvestor.get(row.investorId) ?? 0) > 1 ||
                        row.needsManualPick ||
                        row.category !== "retail");
                    const catLabel = showCategory ? formatCategoryBadge(row.category) : "";
                    return (
                      <div key={row.rowKey} className="narada-row">
                        <div className="narada-row-main">
                          {row.selectable && (
                            <input
                              type="checkbox"
                              checked={row.selected}
                              onChange={() => handleToggleRow(row.rowKey)}
                              aria-label={`Select ${row.investorFullName}${catLabel ? ` (${catLabel})` : ""}`}
                              className="narada-row-check"
                            />
                          )}
                          <div className="narada-row-info">
                            <div className="narada-row-name">{row.investorFullName}</div>
                            <div className="narada-row-meta">
                              <span className="mono">{row.maskedPan}</span>
                              {catLabel && <span className="narada-cat-badge">{catLabel}</span>}
                              {subDetail && <span> · {subDetail}</span>}
                            </div>
                          </div>
                          <div className="narada-row-right">
                            {renderRowStatusPill(row)}
                          </div>
                        </div>

                        {manualShareChoices.length > 0 && (
                          <div className="narada-row-actions" data-manual-pick-row={row.rowKey}>
                            <span style={{ fontSize: 11, color: "#92400E", fontWeight: 600 }}>Pick shares:</span>
                            {manualShareChoices.map((sh) => (
                              <button
                                key={sh}
                                type="button"
                                className={`pill ${row.manualPickedShares === sh ? "active" : ""}`}
                                aria-pressed={row.manualPickedShares === sh}
                                aria-label={
                                  sh > 0
                                    ? `Pick ${sh} shares for ${row.investorFullName}${catLabel ? ` (${catLabel})` : ""}`
                                    : `Pick Not Allotted for ${row.investorFullName}${catLabel ? ` (${catLabel})` : ""}`
                                }
                                onClick={() => handleManualPick(row.rowKey, sh)}
                              >
                                {sh > 0 ? `${sh} sh` : "Not Allotted"}
                              </button>
                            ))}
                          </div>
                        )}

                        {row.group === "error" && !running && (
                          <div className="narada-row-actions">
                            <button
                              type="button"
                              className="narada-link-btn"
                              aria-label={`Retry check for ${row.investorFullName}`}
                              onClick={() => void executeCheck({ onlyInvestorIds: new Set([row.investorId]) })}
                            >
                              Retry this PAN
                            </button>
                          </div>
                        )}

                        {row.group === "allotted" && !row.hasApplication && (
                          <div className="narada-row-actions">
                            <button
                              type="button"
                              className="narada-link-btn"
                              onClick={() => onLogUnappliedApplication(ipo.id, row.investorId)}
                            >
                              + Log in Applications
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}

                  {/* Live pending rows while checking */}
                  {pendingTargets.map((t) => (
                    <div key={`pending-${t.investor.id}`} className="narada-row">
                      <div className="narada-row-main">
                        <div className="narada-row-info">
                          <div className="narada-row-name">{t.investor.fullName}</div>
                          <div className="narada-row-meta">
                            <span className="mono">{t.investor.maskedPan}</span>
                          </div>
                        </div>
                        <div className="narada-row-right">
                          <span className="narada-status-pill pill-checking">Checking</span>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {/* Collapsed Not Applied Section */}
              {didNotApplyRows.length > 0 && (
                <div className="narada-list">
                  <button
                    type="button"
                    className="narada-collapse-trigger"
                    onClick={() => setDidNotApplyExpanded((e) => !e)}
                  >
                    <span>Not applied ({didNotApplyRows.length})</span>
                    {didNotApplyExpanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                  </button>
                  {didNotApplyExpanded &&
                    didNotApplyRows.map((row) => (
                      <div key={row.rowKey} className="narada-row">
                        <div className="narada-row-main">
                          <div className="narada-row-info">
                            <div className="narada-row-name">{row.investorFullName}</div>
                            <div className="narada-row-meta">
                              <span className="mono">{row.maskedPan}</span>
                            </div>
                          </div>
                          <div className="narada-row-right">
                            <span className="narada-status-pill pill-muted">Not Applied</span>
                          </div>
                        </div>
                      </div>
                    ))}
                </div>
              )}
            </>
          )}
        </div>

        {/* Smart Sticky Bottom Bar — ONLY shown when not actively running and updates are selected */}
        {onboardingStep === null && canSaveNow && (
          <div className="narada-footer">
            <button
              type="button"
              className="btn btn-primary"
              style={{ width: "100%", minHeight: 46, fontSize: 14, fontWeight: 700 }}
              disabled={running}
              onClick={handleApply}
            >
              Save {selectedCount} {selectedCount === 1 ? "update" : "updates"} to Applications
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
