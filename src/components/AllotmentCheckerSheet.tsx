import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  KeyRound,
  Lock,
  LogIn,
  RefreshCw,
  Search,
  Square,
  X,
  XCircle,
} from "lucide-react";
import { isValidPan, normalizePan } from "../engine/hash";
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
  resolveManualMultiBidPick,
  runAllotmentCheckBatch,
  type AllotmentPreviewRow,
  type CheckerInvestorTarget,
  type CheckerScope,
} from "../services/allotmentRunner";

const REGISTRAR_LABELS: Record<SupportedRegistrar, string> = {
  mufg: "MUFG / Link Intime",
  kfintech: "KFintech",
  bigshare: "Bigshare",
};

const REGISTRAR_SHORT: Record<SupportedRegistrar, string> = {
  mufg: "MUFG",
  kfintech: "KFintech",
  bigshare: "Bigshare",
};

export interface AllotmentCheckerSheetProps {
  ipo: IpoRecord;
  investors: InvestorAccount[];
  applications: ApplicationRecord[];
  panVault: Map<string, string>;
  signedIn: boolean;
  hasPassphrase: boolean;
  minPassphraseLength: number;
  getIdToken: () => Promise<string>;
  onSignIn: () => Promise<void>;
  onSetVaultPassphrase: (passphrase: string) => Promise<void>;
  onSaveSinglePan: (investorId: string, pan: string) => Promise<void>;
  onRecoverV1Pans: (v1CloudPasscode?: string) => Promise<string>;
  onSaveRegistrarOverride: (ipoId: string, override: IpoRegistrarOverride | undefined) => void;
  onApplyPreview: (params: {
    rows: AllotmentPreviewRow[];
    runId: string;
    checkedAt: string;
    registrarLabel: string;
  }) => { appliedCount: number; skippedCount: number; errors: string[] };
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

  const [scope, setScope] = useState<CheckerScope>("all");
  const [registrar, setRegistrar] = useState<SupportedRegistrar | "">(
    validOverride?.registrar || detectedReg || ""
  );
  const [selectedCompany, setSelectedCompany] = useState<WorkerCompany | null>(
    validOverride ? { id: validOverride.companyId, name: validOverride.companyName } : null
  );
  const [availableCompanies, setAvailableCompanies] = useState<WorkerCompany[]>([]);
  const [companyPickerOpen, setCompanyPickerOpen] = useState(false);
  const [companySearch, setCompanySearch] = useState("");
  const [loadingCompanies, setLoadingCompanies] = useState(false);

  const [running, setRunning] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number }>({ done: 0, total: 0 });
  const [resultsByInvestorId, setResultsByInvestorId] = useState<Record<string, WorkerCheckItem>>({});
  const [previewRows, setPreviewRows] = useState<AllotmentPreviewRow[]>([]);
  const [runId, setRunId] = useState<string>("");
  const [checkedAt, setCheckedAt] = useState<string>("");
  const [statusMsg, setStatusMsg] = useState<string>("");
  const [errorMsg, setErrorMsg] = useState<string>("");
  const [didNotApplyExpanded, setDidNotApplyExpanded] = useState(false);

  // Inline setup states
  const [newPassphrase, setNewPassphrase] = useState("");
  const [passErr, setPassErr] = useState("");
  const [savePansExpanded, setSavePansExpanded] = useState(false);
  const [panDrafts, setPanDrafts] = useState<Record<string, string>>({});
  const [v1Passcode, setV1Passcode] = useState("");
  const [recoveryMsg, setRecoveryMsg] = useState("");
  const [busySetup, setBusySetup] = useState(false);

  const autoStartedRef = useRef(false);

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
  }) => {
    const reg = params?.overrideReg ?? registrar;
    if (!signedIn) {
      setErrorMsg("Sign in with Google first to query the live registrar.");
      return;
    }
    if (!hasPassphrase) {
      setErrorMsg("Set your vault passphrase first so saved PANs stay encrypted.");
      return;
    }
    if (!reg) {
      setCompanyPickerOpen(true);
      setStatusMsg("Pick the IPO's registrar below to start checking.");
      return;
    }

    const targets = params?.onlyInvestorIds
      ? activeTargets.filter((t) => params.onlyInvestorIds!.has(t.investor.id))
      : activeTargets;
    if (targets.length === 0) {
      setErrorMsg(
        scope === "applied"
          ? "No saved PANs found for applicants in this IPO. Save PANs below or switch to All saved PANs."
          : "No saved PANs in your vault yet. Recover from v1 or save PANs below."
      );
      return;
    }

    stopActiveRun();
    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setRetrying(false);
    setErrorMsg("");
    setStatusMsg("");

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
      setStatusMsg(`Matching "${ipo.name}" on ${REGISTRAR_LABELS[reg]}...`);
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
          setStatusMsg(
            iposResp.availableCompanies.length > 0
              ? `"${ipo.name}" did not auto-match on ${REGISTRAR_SHORT[reg]}. Pick it from the list below.`
              : `No IPOs listed on ${REGISTRAR_SHORT[reg]} right now. Try another registrar or enter manually.`
          );
          return;
        }
      } catch (err: unknown) {
        if (!controller.signal.aborted) {
          setRunning(false);
          setErrorMsg(err instanceof Error ? err.message : "Could not fetch registrar IPO list.");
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
    setStatusMsg(`Checking 0 of ${targets.length} PANs on ${REGISTRAR_SHORT[reg]}...`);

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
        setPreviewRows(buildAllotmentPreviewRows(activeTargets, merged));
        setStatusMsg(
          p.retrying
            ? `Retrying rate-limited PANs (${p.completedInvestors}/${p.totalInvestors})...`
            : `Checking ${p.completedInvestors} of ${p.totalInvestors} PANs...`
        );
      },
    });

    if (controller.signal.aborted) {
      setRunning(false);
      setRetrying(false);
      setStatusMsg("Check stopped. Partial results shown below (read-only).");
      return;
    }

    const finalMerged = { ...baseResults, ...batchRes.resultsByInvestorId };
    setResultsByInvestorId(finalMerged);
    setPreviewRows(buildAllotmentPreviewRows(activeTargets, finalMerged));
    setCheckedAt(batchRes.checkedAt);
    setRunning(false);
    setRetrying(false);
    setStatusMsg(
      batchRes.failedInvestorIds.length > 0
        ? `Checked ${targets.length} PANs (${batchRes.failedInvestorIds.length} failed — tap Retry failed). Review below before applying.`
        : `Checked ${targets.length} PANs on ${REGISTRAR_SHORT[reg]}. Preview only — nothing saved until you tap Apply.`
    );
  };

  // True one-tap auto-start when prerequisites are met
  useEffect(() => {
    if (autoStartedRef.current) return;
    if (signedIn && hasPassphrase && registrar && activeTargets.length > 0) {
      autoStartedRef.current = true;
      void executeCheck();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signedIn, hasPassphrase, registrar, activeTargets.length]);

  const handleSelectRegistrar = async (reg: SupportedRegistrar) => {
    stopActiveRun();
    setRegistrar(reg);
    setSelectedCompany(null);
    setCompanyPickerOpen(true);
    if (signedIn) {
      const resp = await fetchRegistrarCompanies(reg, false);
      if (resp?.matchedCompany) {
        setSelectedCompany(resp.matchedCompany);
      }
    }
  };

  const handlePickCompany = (comp: WorkerCompany) => {
    if (!registrar) return;
    setSelectedCompany(comp);
    setCompanyPickerOpen(false);
    onSaveRegistrarOverride(ipo.id, {
      registrar,
      companyId: comp.id,
      companyName: comp.name,
      ipoIdentity: computeIpoIdentity(ipo),
      source: "manual",
    });
    if (signedIn && hasPassphrase && activeTargets.length > 0) {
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

  const counts = useMemo(() => {
    let allotted = 0;
    let verification = 0;
    let error = 0;
    let notAllotted = 0;
    let didNotApply = 0;
    for (const r of scopedRows) {
      if (r.group === "allotted") allotted++;
      else if (r.group === "verification_required") verification++;
      else if (r.group === "error") error++;
      else if (r.group === "not_allotted") notAllotted++;
      else didNotApply++;
    }
    return { allotted, verification, error, notAllotted, didNotApply };
  }, [scopedRows]);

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

  const handleManualPick = (rowKey: string, allottedShares: number) => {
    setPreviewRows((prev) =>
      prev.map((r) => (r.rowKey === rowKey ? resolveManualMultiBidPick(r, allottedShares) : r))
    );
  };

  const handleApply = () => {
    if (selectedCount === 0) return;
    const regLabel = registrar ? REGISTRAR_SHORT[registrar] : "Registrar";
    const res = onApplyPreview({
      rows: previewRows,
      runId: runId || `manual-${Date.now()}`,
      checkedAt: checkedAt || new Date().toISOString(),
      registrarLabel: regLabel,
    });
    if (res.errors.length > 0) {
      setErrorMsg(`Applied ${res.appliedCount}, ${res.errors.length} error(s): ${res.errors[0]}`);
    } else {
      setStatusMsg(`Applied ${res.appliedCount} verified result(s) to Applications.`);
      // Refresh preview protection pills so applied rows show Saved ✓
      setPreviewRows((prev) =>
        prev.map((r) =>
          r.selected && r.applicationId && !r.needsManualPick
            ? { ...r, selected: false, selectable: false, protectedReason: "Saved ✓" }
            : r
        )
      );
    }
  };

  return (
    <div className="narada-backdrop" role="dialog" aria-modal="true" aria-label="Check Allotment">
      <div className="narada-sheet">
        {/* Sticky Header */}
        <div className="narada-header">
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ fontSize: 16, fontWeight: 700, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {ipo.name}
            </div>
            <div style={{ fontSize: 11, color: "#64748B", marginTop: 2 }}>
              Allotment {ipo.allotmentDate} · Read-only preview until you tap Apply
            </div>
          </div>
          <button
            className="btn btn-sm"
            aria-label="Close allotment checker"
            onClick={() => {
              stopActiveRun();
              onClose();
            }}
          >
            <X size={16} />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="narada-body">
          {/* Registrar & Company Chip */}
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <button
              className="pill active"
              style={{ display: "inline-flex", alignItems: "center", gap: 6, maxWidth: "100%" }}
              onClick={() => {
                const nextOpen = !companyPickerOpen;
                setCompanyPickerOpen(nextOpen);
                if (nextOpen && registrar && availableCompanies.length === 0 && signedIn) {
                  void fetchRegistrarCompanies(registrar, false);
                }
              }}
            >
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {registrar
                  ? `${REGISTRAR_SHORT[registrar]} · ${selectedCompany ? selectedCompany.name : "Select IPO"}`
                  : "Pick registrar"}
              </span>
              <span style={{ opacity: 0.85, fontSize: 11 }}>· Change</span>
            </button>
          </div>

          {/* Registrar & Company Fallback Drawer */}
          {companyPickerOpen && (
            <div className="card form-stack" style={{ padding: 12 }}>
              <div style={{ fontSize: 12, fontWeight: 700 }}>1. Choose registrar</div>
              <div className="pill-row">
                {(["mufg", "kfintech", "bigshare"] as SupportedRegistrar[]).map((r) => (
                  <button
                    key={r}
                    className={`pill ${registrar === r ? "active" : ""}`}
                    onClick={() => void handleSelectRegistrar(r)}
                  >
                    {REGISTRAR_LABELS[r]}
                  </button>
                ))}
              </div>
              {registrar && signedIn && (
                <>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 4 }}>
                    <div style={{ fontSize: 12, fontWeight: 700 }}>2. Select IPO on {REGISTRAR_SHORT[registrar]}</div>
                    <button
                      className="btn btn-sm"
                      disabled={loadingCompanies}
                      onClick={() => void fetchRegistrarCompanies(registrar, true)}
                    >
                      <RefreshCw size={12} /> {loadingCompanies ? "Loading..." : "Refresh list"}
                    </button>
                  </div>
                  <input
                    className="search-input"
                    placeholder="Search registrar IPO name..."
                    value={companySearch}
                    onChange={(e) => setCompanySearch(e.target.value)}
                  />
                  <div style={{ maxHeight: 180, overflowY: "auto", display: "flex", flexDirection: "column", gap: 4 }}>
                    {filteredCompanies.length === 0 ? (
                      <div style={{ fontSize: 12, color: "#64748B", padding: 6 }}>
                        {loadingCompanies ? "Fetching live IPO list..." : "No matching IPOs listed on this registrar."}
                      </div>
                    ) : (
                      filteredCompanies.map((c) => (
                        <button
                          key={c.id}
                          className={`btn btn-sm ${selectedCompany?.id === c.id ? "btn-teal" : ""}`}
                          style={{ justifyContent: "flex-start", textAlign: "left" }}
                          onClick={() => handlePickCompany(c)}
                        >
                          {c.name}
                        </button>
                      ))
                    )}
                  </div>
                </>
              )}
            </div>
          )}

          {/* Inline Prerequisite 1: Google Sign-In */}
          {!signedIn && (
            <div className="card form-stack" style={{ padding: 12, background: "#FFFBEB", borderColor: "#FDE68A" }}>
              <div style={{ fontSize: 13, fontWeight: 700, color: "#92400E" }}>Sign in required for live registrar checks</div>
              <div style={{ fontSize: 12, color: "#78350F" }}>
                The private allotment checker authenticates with your Google account so registrar lookups stay rate-limited to you.
              </div>
              <button className="btn btn-sm btn-primary" onClick={() => void onSignIn()}>
                <LogIn size={14} /> Sign in with Google
              </button>
            </div>
          )}

          {/* Inline Prerequisite 2: Vault Passphrase (No-Downgrade Rule) */}
          {!hasPassphrase && (
            <div className="card form-stack" style={{ padding: 12, background: "#F8FAFC" }}>
              <div style={{ fontSize: 13, fontWeight: 700, display: "flex", alignItems: "center", gap: 6 }}>
                <Lock size={14} /> Set a vault passphrase to store PANs encrypted
              </div>
              <div style={{ fontSize: 12, color: "#475569" }}>
                Full PANs are stored only inside your passphrase-encrypted vault (never in device-key or plaintext storage).
              </div>
              <input
                type="password"
                className="search-input"
                placeholder={`Vault passphrase (min ${minPassphraseLength} chars)`}
                value={newPassphrase}
                onChange={(e) => setNewPassphrase(e.target.value)}
              />
              {passErr && <div style={{ fontSize: 12, color: "#B91C1C" }}>{passErr}</div>}
              <button
                className="btn btn-sm btn-primary"
                disabled={busySetup}
                onClick={async () => {
                  if (newPassphrase.length < minPassphraseLength) {
                    setPassErr(`Passphrase must be at least ${minPassphraseLength} characters.`);
                    return;
                  }
                  setPassErr("");
                  setBusySetup(true);
                  try {
                    await onSetVaultPassphrase(newPassphrase);
                    setNewPassphrase("");
                  } catch (err: unknown) {
                    setPassErr(err instanceof Error ? err.message : "Failed to set passphrase.");
                  } finally {
                    setBusySetup(false);
                  }
                }}
              >
                <KeyRound size={14} /> Enable Encrypted PAN Vault
              </button>
            </div>
          )}

          {/* Inline Prerequisite 3: Recover v1 PANs / Save Missing PANs Once */}
          {hasPassphrase && missingPanInvestors.length > 0 && (
            <div className="card form-stack" style={{ padding: 12 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                <div style={{ fontSize: 12, fontWeight: 700 }}>
                  {allSavedTargets.length} of {investors.length} investor PANs saved ({missingPanInvestors.length} missing)
                </div>
                <button className="btn btn-sm" onClick={() => setSavePansExpanded((v) => !v)}>
                  {savePansExpanded ? "Hide" : "Save PANs once"}
                </button>
              </div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
                {signedIn && (
                  <input
                    type="password"
                    className="search-input"
                    style={{ flex: "1 1 160px", minWidth: 0 }}
                    placeholder="v1 passcode (if cloud PANs locked)"
                    value={v1Passcode}
                    onChange={(e) => setV1Passcode(e.target.value)}
                  />
                )}
                <button
                  className="btn btn-sm btn-teal"
                  disabled={busySetup}
                  onClick={async () => {
                    setBusySetup(true);
                    setRecoveryMsg("");
                    try {
                      const msg = await onRecoverV1Pans(v1Passcode || undefined);
                      setRecoveryMsg(msg);
                      setV1Passcode("");
                    } catch (err: unknown) {
                      setRecoveryMsg(err instanceof Error ? err.message : "Recovery failed.");
                    } finally {
                      setBusySetup(false);
                    }
                  }}
                >
                  Recover saved PANs from v1
                </button>
              </div>
              {recoveryMsg && <div style={{ fontSize: 12, color: "#334155" }}>{recoveryMsg}</div>}
              {savePansExpanded && (
                <div className="form-stack" style={{ marginTop: 6 }}>
                  {missingPanInvestors.map((inv) => {
                    const draft = panDrafts[inv.id] ?? "";
                    const valid = isValidPan(draft);
                    return (
                      <div key={inv.id} style={{ display: "flex", gap: 6, alignItems: "center" }}>
                        <div style={{ fontSize: 12, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {inv.fullName}
                        </div>
                        <input
                          className="search-input"
                          style={{ width: 126 }}
                          autoCapitalize="characters"
                          maxLength={10}
                          placeholder="ABCDE1234F"
                          value={draft}
                          onChange={(e) =>
                            setPanDrafts((prev) => ({ ...prev, [inv.id]: e.target.value.toUpperCase() }))
                          }
                        />
                        <button
                          className="btn btn-sm btn-primary"
                          disabled={!valid || busySetup}
                          onClick={async () => {
                            setBusySetup(true);
                            try {
                              await onSaveSinglePan(inv.id, normalizePan(draft));
                              setPanDrafts((prev) => {
                                const next = { ...prev };
                                delete next[inv.id];
                                return next;
                              });
                            } finally {
                              setBusySetup(false);
                            }
                          }}
                        >
                          Save
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Scope Selector & Primary Run / Stop Controls */}
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <div className="pill-row">
              <button
                className={`pill ${scope === "all" ? "active" : ""}`}
                disabled={running}
                onClick={() => setScope("all")}
              >
                All saved PANs ({allSavedTargets.length})
              </button>
              <button
                className={`pill ${scope === "applied" ? "active" : ""}`}
                disabled={running}
                onClick={() => setScope("applied")}
              >
                Applied ({appliedSavedTargets.length})
              </button>
            </div>

            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {!running ? (
                <button
                  className="btn btn-primary"
                  style={{ flex: 1 }}
                  disabled={!signedIn || !hasPassphrase || activeTargets.length === 0}
                  onClick={() => void executeCheck()}
                >
                  <Search size={15} /> Check {activeTargets.length} PAN{activeTargets.length === 1 ? "" : "s"}
                </button>
              ) : (
                <button className="btn btn-danger" style={{ flex: 1 }} onClick={stopActiveRun}>
                  <Square size={14} /> Stop ({progress.done}/{progress.total})
                </button>
              )}
              {!running && failedInvestorIds.length > 0 && (
                <button
                  className="btn btn-teal"
                  onClick={() => void executeCheck({ onlyInvestorIds: new Set(failedInvestorIds) })}
                >
                  <RefreshCw size={14} /> Retry failed ({failedInvestorIds.length})
                </button>
              )}
            </div>
          </div>

          {/* Live Progress Bar */}
          {running && progress.total > 0 && (
            <div className="card" style={{ padding: 10 }}>
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}>
                {retrying ? "Retrying rate-limited PANs..." : `Checking ${progress.done} of ${progress.total} PANs...`}
              </div>
              <div style={{ height: 6, background: "#E2E8F0", borderRadius: 999, overflow: "hidden" }}>
                <div
                  style={{
                    height: "100%",
                    width: `${Math.min(100, Math.round((progress.done / progress.total) * 100))}%`,
                    background: "#0D9488",
                    transition: "width 180ms ease",
                  }}
                />
              </div>
            </div>
          )}

          {statusMsg && <div style={{ fontSize: 12, color: "#334155" }}>{statusMsg}</div>}
          {errorMsg && (
            <div className="card" style={{ padding: 10, background: "#FEF2F2", borderColor: "#FECACA", color: "#991B1B", fontSize: 12 }}>
              {errorMsg}
            </div>
          )}

          {/* 1-Line Summary Bar */}
          {previewRows.length > 0 && (
            <div className="card" style={{ padding: 10, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", fontSize: 12, fontWeight: 600 }}>
              <span className="badge badge-green">{counts.allotted} Allotted</span>
              <span className="badge badge-slate">{counts.notAllotted} Not Allotted</span>
              {counts.verification > 0 && <span className="badge badge-amber">{counts.verification} Verification Req.</span>}
              {counts.error > 0 && <span className="badge badge-red">{counts.error} Unavailable</span>}
              <span className="badge badge-slate">{counts.didNotApply} Not Found</span>
              {checkedAt && (
                <span style={{ fontSize: 11, fontWeight: 400, color: "#64748B", marginLeft: "auto" }}>
                  {new Date(checkedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                </span>
              )}
            </div>
          )}

          {/* Sorted Result Cards (Allotted -> Verification/Error -> Not Allotted) */}
          {visibleMainRows.map((row) => {
            const toneClass =
              row.group === "allotted"
                ? "badge-green"
                : row.group === "verification_required"
                ? "badge-amber"
                : row.group === "error"
                ? "badge-red"
                : "badge-slate";
            const statusLabel =
              row.group === "allotted"
                ? `Allotted ${row.allottedShares} sh`
                : row.group === "verification_required"
                ? row.needsManualPick
                  ? "Select bid outcome"
                  : "Verification Required"
                : row.group === "error"
                ? "Unavailable"
                : "Not Allotted";

            return (
              <div key={row.rowKey} className="card" style={{ padding: 12, display: "flex", flexDirection: "column", gap: 6 }}>
                <div style={{ display: "flex", alignItems: "flex-start", gap: 8 }}>
                  {row.selectable && (
                    <input
                      type="checkbox"
                      checked={row.selected}
                      onChange={() => handleToggleRow(row.rowKey)}
                      style={{ marginTop: 3, width: 16, height: 16 }}
                    />
                  )}
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 14, fontWeight: 700, wordBreak: "break-word" }}>
                      {row.investorFullName}
                    </div>
                    <div style={{ fontSize: 11, color: "#64748B" }}>
                      PAN {row.maskedPan}
                      {row.category ? ` · ${row.category.toUpperCase()} · ${row.sharesApplied} sh applied` : ""}
                    </div>
                  </div>
                  <span className={`badge ${toneClass}`} style={{ flexShrink: 0, display: "inline-flex", alignItems: "center", gap: 4 }}>
                    {row.group === "allotted" && <CheckCircle2 size={12} />}
                    {row.group === "verification_required" && <AlertTriangle size={12} />}
                    {row.group === "error" && <XCircle size={12} />}
                    {statusLabel}
                  </span>
                </div>

                {/* Unapplied investor with registrar hit */}
                {!row.hasApplication && (
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 12 }}>
                    <span style={{ color: row.group === "allotted" ? "#15803D" : "#64748B", fontWeight: row.group === "allotted" ? 600 : 400 }}>
                      {row.group === "allotted"
                        ? "Allotted — No application recorded yet"
                        : "No application logged in this IPO"}
                    </span>
                    <button
                      className="btn btn-sm"
                      onClick={() => onLogUnappliedApplication(ipo.id, row.investorId)}
                    >
                      Log application?
                    </button>
                  </div>
                )}

                {/* Draft badge */}
                {row.hasApplication && row.isDraft && (
                  <div style={{ fontSize: 11, color: "#B45309", fontWeight: 600 }}>
                    Draft — applying will mark submitted
                  </div>
                )}

                {/* Protected authoritative / manual result pill */}
                {row.protectedReason && (
                  <div style={{ fontSize: 11, color: "#0D9488", fontWeight: 600 }}>
                    {row.protectedReason}
                  </div>
                )}

                {/* Applied + not_found explanation */}
                {row.hasApplication && row.workerStatus === "not_found" && !row.needsManualPick && (
                  <div style={{ fontSize: 11, color: "#92400E" }}>
                    No registrar record found. Blocked capital stays untouched until verified manually.
                  </div>
                )}

                {/* Error message */}
                {row.error && (
                  <div style={{ fontSize: 11, color: "#B91C1C" }}>{row.error}</div>
                )}

                {/* Multi-bid same-share tie manual pick */}
                {row.needsManualPick && row.hasApplication && row.candidateRecords && row.candidateRecords.length > 0 && (
                  <div style={{ background: "#FFFBEB", padding: 8, borderRadius: 8, display: "flex", flexDirection: "column", gap: 6 }}>
                    <div style={{ fontSize: 11, fontWeight: 700, color: "#92400E" }}>
                      Ambiguous or unmatched registrar record — pick outcome for this bid:
                    </div>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      {[...new Set(row.candidateRecords.map((c) => c.allottedShares))].map((sh) => (
                        <button
                          key={sh}
                          className="btn btn-sm"
                          onClick={() => handleManualPick(row.rowKey, sh)}
                        >
                          {sh > 0 ? `Allotted ${sh} sh` : "Not Allotted (0 sh)"}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            );
          })}

          {/* Collapsed "Did not apply / Not found" group */}
          {didNotApplyRows.length > 0 && (
            <div className="card" style={{ padding: 10 }}>
              <button
                className="btn btn-sm"
                style={{ width: "100%", justifyContent: "space-between", background: "transparent", border: "none", padding: 4 }}
                onClick={() => setDidNotApplyExpanded((v) => !v)}
              >
                <span style={{ fontWeight: 600, color: "#475569" }}>
                  Not found / Did not apply ({didNotApplyRows.length})
                </span>
                {didNotApplyExpanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
              </button>
              {didNotApplyExpanded && (
                <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
                  {didNotApplyRows.map((row) => (
                    <div key={row.rowKey} style={{ display: "flex", justifyContent: "space-between", fontSize: 12, paddingTop: 6, borderTop: "1px solid #F1F5F9" }}>
                      <span style={{ fontWeight: 500 }}>{row.investorFullName}</span>
                      <span style={{ color: "#64748B" }}>{row.maskedPan}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Sticky Bottom Apply Bar */}
        <div className="narada-footer">
          <button
            className="btn btn-primary"
            style={{ width: "100%" }}
            disabled={selectedCount === 0 || running}
            onClick={handleApply}
          >
            Apply {selectedCount} result{selectedCount === 1 ? "" : "s"} to Applications
          </button>
        </div>
      </div>
    </div>
  );
};
