// @vitest-environment jsdom
// Pass 3: real UI tests (render, click, type). SYNTHETIC data only.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import App from "./App";
import { AllotmentCheckerSheet } from "./components/AllotmentCheckerSheet";
import { CapitalLedgerEngine } from "./engine/ledger";
import { sha256HexSync } from "./engine/hash";
import { runAppSaveSinglePanFlow } from "./services/appVaultFlows";
import { MIN_PASSPHRASE_LENGTH } from "./engine/backup";
import { LAKH_2, LAKH_5 } from "./engine/types";
import type { InvestorAccount, IpoRecord } from "./engine/types";
import { encryptSnapshotForLocalCache, markLocalDeviceKeyPayload, LOCAL_VAULT_KEY_STORAGE } from "./services/localState";
import { LOCAL_CACHE_KEY, sha256Hex } from "./services/firebaseSync";

type User = ReturnType<typeof userEvent.setup>;
const NOW = "2027-01-01T10:00:00+05:30";
const KEY = "synthetic-device-key-for-ui-tests";

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 404 })));
  window.scrollTo = () => {};
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function ipo(): IpoRecord {
  return {
    id: "IPO-OPEN", name: "Open Synthetic IPO", board: "mainboard", status: "open",
    openDate: "2026-12-30", closeDate: "2027-01-03", allotmentDate: "2027-01-05",
    asbaUnlockDatetime: "2027-01-06T10:00:00+05:30", listingDate: "2027-01-08",
    timelineSource: "test", timelineVerifiedAt: NOW, timelineStatus: "estimated", timelineTimezone: "Asia/Kolkata", timelineVersion: 1,
    lowerBandPaisa: 9500, upperBandPaisa: 10000, finalIssuePricePaisa: null, lotSize: 10, registrar: "Synthetic Registrar",
    quotas: {
      shareholder: { enabled: false, maxAmountPaisa: LAKH_2, discountPerSharePaisa: 0, combinableWithMain: true },
      employee: { enabled: false, maxAmountPaisa: LAKH_5, discountPerSharePaisa: 0, combinableWithMain: true },
      policyholder: { enabled: false, maxAmountPaisa: LAKH_2, discountPerSharePaisa: 0, combinableWithMain: true },
    },
    duplicatePolicy: { policyId: "SEBI-STD-V1", allowReservedWithMain: true, allowMultipleReserved: true },
  } as IpoRecord;
}

function inv(id: string, fullName: string, over: Partial<InvestorAccount> = {}): InvestorAccount {
  return {
    id, fullName, entityType: "individual", maskedPan: "XXXXXXXXXX", panHash: "no-pan-" + id.toLowerCase(),
    demats: [{ id: "DM-" + id, broker: "Zerodha", maskedDemat: "DP-XXXX0414", isPrimary: true }],
    banks: [{ id: "BK-" + id, bankName: "HDFC Bank", maskedAccount: "XXXX4102", asbaSupported: true, upiSupported: true }],
    defaultDematId: "DM-" + id, defaultBankId: "BK-" + id,
    ...over,
  };
}

async function seed(build: (e: CapitalLedgerEngine) => void) {
  const e = new CapitalLedgerEngine();
  e.addIpo(ipo());
  build(e);
  const enc = await encryptSnapshotForLocalCache(e.exportState(), KEY, NOW);
  const marked = markLocalDeviceKeyPayload(enc.encryptedPayload);
  localStorage.setItem(LOCAL_CACHE_KEY, JSON.stringify({ revision: 0, baseRevision: 0, dirty: true, deviceId: "ui-test", updatedAt: NOW, encryptedPayload: marked, checksumSha256: await sha256Hex(marked) }));
  localStorage.setItem(LOCAL_VAULT_KEY_STORAGE, KEY);
}

async function openInvestors(user: User) {
  const buttons = await screen.findAllByRole("button", { name: /^\s*Investors\s*$/ });
  await user.click(buttons[buttons.length - 1]!);
  await screen.findByRole("button", { name: "Add investor / entity" });
}
function sheet(): HTMLElement {
  return (document.querySelector(".sheet-title") as HTMLElement).closest(".sheet-panel") as HTMLElement;
}
function rowOf(name: string): HTMLElement {
  const el = screen.getAllByText(name).map((n) => n.closest(".row-item")).find(Boolean);
  if (!el) throw new Error("row not found");
  return el as HTMLElement;
}
async function openEdit(user: User, name: string) {
  await user.click(rowOf(name));
  await screen.findByText("Edit investor / entity");
  return sheet();
}
async function start() {
  const user = userEvent.setup();
  render(<App />);
  await waitFor(() => expect(document.body.textContent).toContain("IPO Tracker"));
  await openInvestors(user);
  return user;
}

describe("pass 3 UI: placeholders, Corporate pill, PAN replacement, bank warning", () => {
  it("list and edit form never show Primary Broker / XXXXXXXXXX; Corporate pill exists", async () => {
    await seed((e) => {
      e.addInvestor(inv("INV-U", "Unnamed Broker Test", {
        demats: [{ id: "DM-U", broker: "Primary Broker", maskedDemat: "DP-XXXX5678", isPrimary: true }],
        banks: [{ id: "BK-U", bankName: "Primary Bank", maskedAccount: "XXXX9999", asbaSupported: true, upiSupported: true }],
        defaultDematId: "DM-U", defaultBankId: "BK-U",
      }));
      e.addInvestor(inv("INV-N", "No Pan Test"));
    });
    const user = await start();
    await user.click(screen.getByRole("button", { name: "Show masked IDs" }));
    const unnamed = rowOf("Unnamed Broker Test").textContent ?? "";
    expect(unnamed).toMatch(/Demat DP-XXXX5678/);
    expect(unnamed).not.toMatch(/Primary Broker|Primary Bank/);
    expect(rowOf("No Pan Test").textContent).toMatch(/No PAN saved/);
    expect(rowOf("No Pan Test").textContent).not.toMatch(/XXXXXXXXXX/);
    const s = await openEdit(user, "Unnamed Broker Test");
    expect((within(s).getByLabelText("Demat account 1 broker") as HTMLInputElement).value).toBe("");
    expect((within(s).getByLabelText("Bank account 1 name") as HTMLInputElement).value).toBe("");
    expect(within(s).getByRole("button", { name: "Corporate" })).toBeTruthy();
    expect((s.querySelector('input[aria-label="PAN"]') as HTMLInputElement).placeholder).toBe("ABCPE1234F");
    const dematInput = within(s).getByLabelText("Demat account 1 DP / client ID") as HTMLInputElement;
    expect(dematInput.placeholder).toBe("Saved ••••5678");
    expect(document.getElementById(dematInput.getAttribute("aria-describedby")!)?.textContent).toBe("Type the full ID to replace");
    const bankInput = within(s).getByLabelText("Bank account 1 number") as HTMLInputElement;
    expect(bankInput.placeholder).toBe("Saved ••••9999");
    expect(document.getElementById(bankInput.getAttribute("aria-describedby")!)?.textContent).toBe("Type the full number to replace");
  });

  it("Corporate + C-PAN saves without a mismatch warning", async () => {
    const user = await start();
    await user.click(screen.getByRole("button", { name: "Add investor / entity" }));
    const s = sheet();
    await user.type(within(s).getAllByRole("textbox")[0]!, "Corp Test Ltd");
    await user.click(within(s).getByRole("button", { name: "Corporate" }));
    await user.type(s.querySelector('input[aria-label="PAN"]') as HTMLInputElement, "AAACA0002B");
    expect(within(s).queryByText(/Entity type is/)).toBeNull();
    expect(within(s).getByText(/PAN format OK · company/)).toBeTruthy();
    const pass = s.querySelector('input[type="password"]') as HTMLInputElement | null;
    if (pass) await user.type(pass, "SyntheticVault#2026");
    await user.click(within(s).getByRole("button", { name: "Save investor" }));
    await waitFor(() => expect(document.querySelector(".sheet-title")).toBeNull());
    expect(rowOf("Corp Test Ltd").textContent).toMatch(/CORPORATE/);
  });

  it("invalid 4th letter and serial 0000 are hard errors", async () => {
    const user = await start();
    await user.click(screen.getByRole("button", { name: "Add investor / entity" }));
    const s = sheet();
    const pan = s.querySelector('input[aria-label="PAN"]') as HTMLInputElement;
    await user.type(pan, "ABCDE1234F");
    expect(await within(s).findByText(/not a recognised holder type/)).toBeTruthy();
    expect(within(s).queryByRole("button", { name: "Confirm: save this PAN anyway" })).toBeNull();
    await user.clear(pan);
    await user.type(pan, "AAAPA0000A");
    expect(await within(s).findByText(/cannot be 0000/)).toBeTruthy();
  });

  it("typing a replacement PAN clears the staged 'PAN will be removed on Save' banner", async () => {
    const user = await start();
    await user.click(screen.getByRole("button", { name: "Add investor / entity" }));
    let s = sheet();
    await user.type(within(s).getAllByRole("textbox")[0]!, "Replace Pan Test");
    await user.type(s.querySelector('input[aria-label="PAN"]') as HTMLInputElement, "AAAPA0001A");
    const pass = s.querySelector('input[type="password"]') as HTMLInputElement | null;
    if (pass) await user.type(pass, "SyntheticVault#2026");
    await user.click(within(s).getByRole("button", { name: "Save investor" }));
    await waitFor(() => expect(document.querySelector(".sheet-title")).toBeNull());
    s = await openEdit(user, "Replace Pan Test");
    await user.click(within(s).getByRole("button", { name: "Remove saved PAN" }));
    expect(within(s).getByText("PAN will be removed on Save")).toBeTruthy();
    await user.type(s.querySelector('input[aria-label="PAN"]') as HTMLInputElement, "A");
    expect(within(s).queryByText("PAN will be removed on Save")).toBeNull();
    expect(within(s).getByText("PAN saved ✓")).toBeTruthy();
  });

  it("Remove saved PAN + Save shows the removal message together with the update message", async () => {
    const user = await start();
    await user.click(screen.getByRole("button", { name: "Add investor / entity" }));
    let s = sheet();
    await user.type(within(s).getAllByRole("textbox")[0]!, "Remove Pan Test");
    await user.type(s.querySelector('input[aria-label="PAN"]') as HTMLInputElement, "AAAPA0001A");
    const pass = s.querySelector('input[type="password"]') as HTMLInputElement | null;
    if (pass) await user.type(pass, "SyntheticVault#2026");
    await user.click(within(s).getByRole("button", { name: "Save investor" }));
    await waitFor(() => expect(document.querySelector(".sheet-title")).toBeNull());
    s = await openEdit(user, "Remove Pan Test");
    await user.click(within(s).getByRole("button", { name: "Remove saved PAN" }));
    await user.click(within(s).getByRole("button", { name: "Save investor" }));
    await waitFor(() => expect(document.querySelector(".sheet-title")).toBeNull());
    await waitFor(() => expect(document.body.textContent).toMatch(/Updated Remove Pan Test · Removed saved PAN from vault/));
  });

  it("bank warning: alphanumeric account needs one confirmation, then saves; editing resets the confirmation", async () => {
    const user = await start();
    await user.click(screen.getByRole("button", { name: "Add investor / entity" }));
    const s = sheet();
    await user.type(within(s).getAllByRole("textbox")[0]!, "Alpha Bank Test");
    const acct = within(s).getByLabelText("Bank account 1 number");
    await user.type(acct, "12AB5678X9");
    expect(await within(s).findByText("This doesn't look like a typical Indian bank account number (9–18 digits). Save anyway?")).toBeTruthy();
    await user.click(within(s).getByRole("button", { name: "Confirm the Bank 1 account warning to save" }));
    expect(document.querySelector(".sheet-title")).not.toBeNull();
    await user.click(within(s).getByRole("button", { name: "Confirm: save this account anyway" }));
    await user.type(acct, "1");
    expect(within(s).getByRole("button", { name: "Confirm: save this account anyway" })).toBeTruthy();
    await user.click(within(s).getByRole("button", { name: "Confirm: save this account anyway" }));
    await user.click(within(s).getByRole("button", { name: "Save investor" }));
    await waitFor(() => expect(document.querySelector(".sheet-title")).toBeNull());
    await user.click(screen.getByRole("button", { name: "Show masked IDs" }));
    expect(rowOf("Alpha Bank Test").textContent).toMatch(/XXXX8X91/);
  });
});

describe("pass 3 UI: referenced blank row and legacy rows", () => {
  async function seedRefs() {
    await seed((e) => {
      e.addInvestor(inv("INV-R", "Ref Blank Test", {
        demats: [{ id: "DM-R1", broker: "Primary Broker", maskedDemat: "DP-XXXXXXXX", isPrimary: true }],
        banks: [{ id: "BK-R1", bankName: "Primary Bank", maskedAccount: "XXXXXXXX", asbaSupported: true, upiSupported: true }],
        defaultDematId: "DM-R1", defaultBankId: "BK-R1",
      }));
      e.addInvestor(inv("INV-L", "Legacy Ui Test", {
        demats: [
          { id: "DM-L1", broker: "Zerodha", maskedDemat: "DP-XXXX0414", isPrimary: true },
          { id: "DM-L2", broker: "Primary Broker", maskedDemat: "DP-XXXXXXXX", isPrimary: false },
        ],
        banks: [
          { id: "BK-L1", bankName: "HDFC Bank", maskedAccount: "XXXX4102", asbaSupported: true, upiSupported: true },
          { id: "BK-L2", bankName: "Primary Bank", maskedAccount: "legacyui@okbank", asbaSupported: true, upiSupported: true },
        ],
        defaultDematId: "DM-L1", defaultBankId: "BK-L1",
      }));
      e.createApplication({ applicationId: "APP-R1", ipoId: "IPO-OPEN", investorId: "INV-R", dematId: "DM-R1", bankId: "BK-R1", category: "retail", lots: 1, timestamp: NOW, submitted: true });
    });
  }

  it("adding a 2nd Demat beside a referenced blank row saves without an error; blank row kept, not counted", async () => {
    await seedRefs();
    const user = await start();
    let s = await openEdit(user, "Ref Blank Test");
    expect(within(s).getAllByText("Unverified saved row · kept").length).toBe(2);
    await user.click(within(s).getByRole("button", { name: "Add Demat account" }));
    await user.type(within(s).getByLabelText("Demat account 2 broker"), "Zerodha");
    await user.type(within(s).getByLabelText("Demat account 2 DP / client ID"), "1208160000000414");
    await user.click(within(s).getByRole("button", { name: "Add bank account" }));
    await user.type(within(s).getByLabelText("Bank account 2 name"), "HDFC Bank");
    await user.type(within(s).getByLabelText("Bank account 2 number"), "50100123454102");
    await user.click(within(s).getByRole("button", { name: "Save investor" }));
    await waitFor(() => expect(document.querySelector(".sheet-title")).toBeNull());
    expect(rowOf("Ref Blank Test").textContent).toMatch(/1 Demat/);
    expect(rowOf("Ref Blank Test").textContent).toMatch(/HDFC Bank/);
    s = await openEdit(user, "Ref Blank Test");
    // Referenced blank rows are still there (kept for the old application).
    expect(within(s).getByText("Demat 2")).toBeTruthy();
    expect(within(s).getByText("Bank 2")).toBeTruthy();
    // Removing the referenced blank row is still blocked (save guard not weakened).
    await user.click(within(s).getByRole("button", { name: "Remove Demat account 1" }));
    expect(await within(s).findByText(/Demat account 1 is used by this investor's applications, so it cannot be removed/)).toBeTruthy();
  });

  it("legacy UPI mask and saved all-X row survive opening and saving the form unchanged", async () => {
    await seedRefs();
    const user = await start();
    const s = await openEdit(user, "Legacy Ui Test");
    expect((within(s).getByLabelText("Bank account 2 number") as HTMLInputElement).placeholder).toBe("Saved legacy account");
    expect(document.getElementById(within(s).getByLabelText("Bank account 2 number").getAttribute("aria-describedby")!)?.textContent).toMatch(/Saved legacy account ••••bank/);
    expect(document.getElementById(within(s).getByLabelText("Bank account 2 number").getAttribute("aria-describedby")!)?.textContent).not.toContain("legacyui@okbank");
    expect((within(s).getByLabelText("Demat account 2 broker") as HTMLInputElement).value).toBe("");
    await user.click(within(s).getByRole("button", { name: "Save investor" }));
    await waitFor(() => expect(document.querySelector(".sheet-title")).toBeNull());
    const s2 = await openEdit(user, "Legacy Ui Test");
    expect(document.getElementById(within(s2).getByLabelText("Bank account 2 number").getAttribute("aria-describedby")!)?.textContent).toMatch(/Saved legacy account ••••bank/);
    expect(document.getElementById(within(s2).getByLabelText("Bank account 2 number").getAttribute("aria-describedby")!)?.textContent).not.toContain("legacyui@okbank");
    expect(within(s2).getByText("Demat 2")).toBeTruthy();
    expect(within(s2).getByText("Unverified saved row · kept")).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// Checker single-PAN save flow (real component render). The save handler calls the same shared
// flow as App.handleSaveSinglePan.
// ---------------------------------------------------------------------------
function CheckerHarness({ onEngine, persist }: {
  onEngine?: (e: CapitalLedgerEngine) => void;
  persist?: () => Promise<boolean>;
}) {
  const engineRef = useRef<CapitalLedgerEngine | null>(null);
  if (!engineRef.current) {
    const e = new CapitalLedgerEngine();
    e.addIpo(ipo());
    e.addInvestor(inv("INV-OWN", "Owner Test", { maskedPan: "XXXXX0001X", panHash: "pan-" + sha256HexSync("AAAPA0001A") }));
    e.panVault.set("INV-OWN", "AAAPA0001A");
    e.addInvestor(inv("INV-V1", "Legacy Hash Test", { maskedPan: "XXXXX0003X", panHash: "v1-pan-" + sha256HexSync("LLLPL0003A") }));
    e.addInvestor(inv("INV-NEW", "Newbie Test"));
    e.addInvestor(inv("INV-HUF", "Huf Newbie Test", { entityType: "huf" }));
    engineRef.current = e;
  }
  const engine = engineRef.current;
  const [, force] = useState(0);
  const abortRef = useRef<AbortController | null>(null);
  onEngine?.(engine);
  const save = async (investorId: string, pan: string, opts?: { confirmMismatch?: boolean }) => {
    await runAppSaveSinglePanFlow({
      investorId,
      pan,
      opts,
      engine,
      getCurrentSyncPassphrase: () => "SyntheticVault#2026",
      minPassphraseLength: MIN_PASSPHRASE_LENGTH,
      onCommitLocalMutation: () => {
        force((n) => n + 1);
        return persist ? persist() : true;
      },
      onRollback: () => force((n) => n + 1),
    });
  };
  return (
    <AllotmentCheckerSheet
      ipo={ipo()}
      investors={[...engine.investors.values()]}
      applications={[]}
      panVault={new Map(engine.panVault)}
      signedIn
      hasPassphrase
      minPassphraseLength={MIN_PASSPHRASE_LENGTH}
      getIdToken={async () => "synthetic"}
      onSignIn={async () => {}}
      onSetVaultPassphrase={async () => {}}
      onSaveSinglePan={save}
      onRecoverV1Pans={async () => ""}
      onSaveRegistrarOverride={() => {}}
      onApplyPreview={() => ({ appliedCount: 0, skippedCount: 0, errors: [] })}
      onLogUnappliedApplication={() => {}}
      onClose={() => {}}
      abortRef={abortRef}
    />
  );
}

describe("pass 3 I: checker single-PAN save flow (real UI)", () => {
  async function openCheckerPans(user: User) {
    render(<CheckerHarness />);
    const missing = await screen.findByRole("button", { name: /missing PAN/ });
    await user.click(missing);
    await screen.findByText("Add investor PAN");
  }
  const panInput = (name: string) => screen.getByLabelText("PAN for " + name) as HTMLInputElement;
  const rowFor = (name: string) => panInput(name).closest(".pan-entry-row") as HTMLElement;

  it("placeholder says 'No PAN saved'", async () => {
    const user = userEvent.setup();
    await openCheckerPans(user);
    expect(panInput("Newbie Test").placeholder).toBe("No PAN saved");
  });

  it("duplicate PAN is blocked, and correcting it clears the error", async () => {
    const user = userEvent.setup();
    await openCheckerPans(user);
    await user.type(panInput("Newbie Test"), "AAAPA0001A");
    await user.click(within(rowFor("Newbie Test")).getByRole("button", { name: "Save" }));
    expect(await within(rowFor("Newbie Test")).findByText(/already saved for Owner Test/)).toBeTruthy();
    await user.type(panInput("Newbie Test"), "{backspace}B");
    expect(within(rowFor("Newbie Test")).queryByText(/already saved/)).toBeNull();
    await user.click(within(rowFor("Newbie Test")).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByLabelText("PAN for Newbie Test")).toBeNull());
  });

  it("duplicate of a legacy v1-pan- hash is blocked", async () => {
    const user = userEvent.setup();
    await openCheckerPans(user);
    await user.type(panInput("Newbie Test"), "LLLPL0003A");
    await user.click(within(rowFor("Newbie Test")).getByRole("button", { name: "Save" }));
    expect(await within(rowFor("Newbie Test")).findByText(/already saved for Legacy Hash Test/)).toBeTruthy();
  });

  it("mismatch warning needs confirmation; correcting the PAN clears the warning", async () => {
    const user = userEvent.setup();
    await openCheckerPans(user);
    await user.type(panInput("Huf Newbie Test"), "HHHPA0004A");
    await user.click(within(rowFor("Huf Newbie Test")).getByRole("button", { name: "Save" }));
    expect(await within(rowFor("Huf Newbie Test")).findByRole("button", { name: "Confirm: save this PAN anyway" })).toBeTruthy();
    // Correct to a HUF PAN: the old warning disappears immediately.
    await user.clear(panInput("Huf Newbie Test"));
    await user.type(panInput("Huf Newbie Test"), "HHHHH0004A".replace("HHHHA", "HHHHA"));
    await user.clear(panInput("Huf Newbie Test"));
    await user.type(panInput("Huf Newbie Test"), "HHHHH0004A");
    expect(within(rowFor("Huf Newbie Test")).queryByRole("button", { name: "Confirm: save this PAN anyway" })).toBeNull();
    expect(within(rowFor("Huf Newbie Test")).queryByText(/Entity type is HUF/)).toBeNull();
    // Mismatch again, then confirm.
    await user.clear(panInput("Huf Newbie Test"));
    await user.type(panInput("Huf Newbie Test"), "HHHPA0004A");
    await user.click(within(rowFor("Huf Newbie Test")).getByRole("button", { name: "Save" }));
    await user.click(await within(rowFor("Huf Newbie Test")).findByRole("button", { name: "Confirm: save this PAN anyway" }));
    await waitFor(() => expect(screen.queryByLabelText("PAN for Huf Newbie Test")).toBeNull());
  });
});

describe("pass 3b: duplicate + mismatch PAN and symbol-only accounts", () => {
  it("checker shows a mismatching duplicate as a red error, without offering confirmation", async () => {
    const user = userEvent.setup();
    let engine!: CapitalLedgerEngine;
    render(<CheckerHarness onEngine={(e) => { engine = e; }} />);
    await user.click(await screen.findByRole("button", { name: /missing PAN/ }));
    const input = await screen.findByLabelText("PAN for Huf Newbie Test");
    const row = () => screen.getByLabelText("PAN for Huf Newbie Test").closest(".pan-entry-row") as HTMLElement;
    await user.type(input, "AAAPA0001A");
    await user.click(within(row()).getByRole("button", { name: "Save" }));
    const err = await within(row()).findByText(/already saved for Owner Test/);
    expect(err.classList.contains("field-error")).toBe(true);
    expect(row().querySelector(".field-warning")).toBeNull();
    expect(within(row()).queryByRole("button", { name: "Confirm: save this PAN anyway" })).toBeNull();
    expect(engine.panVault.has("INV-HUF")).toBe(false);
  });

  it("checker clears a pending mismatch warning if the PAN becomes a duplicate before confirmation", async () => {
    const user = userEvent.setup();
    let engine!: CapitalLedgerEngine;
    render(<CheckerHarness onEngine={(e) => { engine = e; }} />);
    await user.click(await screen.findByRole("button", { name: /missing PAN/ }));
    const input = await screen.findByLabelText("PAN for Huf Newbie Test");
    const row = () => screen.getByLabelText("PAN for Huf Newbie Test").closest(".pan-entry-row") as HTMLElement;
    await user.type(input, "HHHPA0004A");
    await user.click(within(row()).getByRole("button", { name: "Save" }));
    const confirm = await within(row()).findByRole("button", { name: "Confirm: save this PAN anyway" });
    expect(confirm.closest(".field-warning")).not.toBeNull();
    engine.setInvestorPan("INV-NEW", "HHHPA0004A");
    await user.click(confirm);
    const err = await within(row()).findByText(/already saved for Newbie Test/);
    expect(err.classList.contains("field-error")).toBe(true);
    expect(row().querySelector(".field-warning")).toBeNull();
    expect(within(row()).queryByRole("button", { name: "Confirm: save this PAN anyway" })).toBeNull();
    expect(engine.panVault.has("INV-HUF")).toBe(false);
  });

  it("investor form reports a mismatching duplicate on save and hides the mismatch confirmation", async () => {
    await seed((e) => {
      e.addInvestor(inv("INV-OWN", "Owner Test", { maskedPan: "XXXXX0001X", panHash: "pan-" + sha256HexSync("AAAPA0001A") }));
      e.addInvestor(inv("INV-HUF", "Huf Test", { entityType: "huf" }));
    });
    const user = await start();
    const s = await openEdit(user, "Huf Test");
    await user.type(s.querySelector('input[aria-label="PAN"]') as HTMLInputElement, "AAAPA0001A");
    await user.click(within(s).getByRole("button", { name: "Confirm the PAN / Entity type warning to save" }));
    const err = await within(s).findByText(/already saved for Owner Test/);
    expect(err.classList.contains("inline-error")).toBe(true);
    expect(within(s).queryByRole("button", { name: "Confirm: save this PAN anyway" })).toBeNull();
    expect(within(s).queryByText(/Entity type is HUF/)).toBeNull();
    expect(within(s).getByRole("button", { name: "Fix the duplicate PAN before saving" })).toBeTruthy();
  });

  it.each([
    ["Demat account 1 DP / client ID", "----", "Fix Demat 1 ID before saving", "1208160000000414"],
    ["Demat account 1 DP / client ID", "@@@@", "Fix Demat 1 ID before saving", "1208160000000414"],
    ["Bank account 1 number", "----", "Fix Bank 1 account number before saving", "50100123454102"],
    ["Bank account 1 number", "@@@@", "Fix Bank 1 account number before saving", "50100123454102"],
  ])("investor form blocks %s when it is %s and saves after correction", async (label, value, button, corrected) => {
    await seed((e) => {
      e.addInvestor(inv("INV-S", "Symbol Test"));
    });
    const user = await start();
    const s = await openEdit(user, "Symbol Test");
    const input = within(s).getByLabelText(label);
    fireEvent.change(input, { target: { value } });
    const err = within(s).getByText("Enter the account number");
    expect(err.classList.contains("field-error")).toBe(true);
    expect(within(s).queryByRole("button", { name: "Confirm: save this account anyway" })).toBeNull();
    await user.click(within(s).getByRole("button", { name: button }));
    expect(document.querySelector(".sheet-title")?.textContent).toBe("Edit investor / entity");
    expect(within(s).getAllByText(/Enter the account number/).length).toBeGreaterThan(0);
    expect(within(s).getByLabelText(label)).toBe(input);
    expect((input as HTMLInputElement).value).toBe(value);
    fireEvent.change(input, { target: { value: corrected } });
    expect(within(s).queryByText("Enter the account number")).toBeNull();
    await user.click(within(s).getByRole("button", { name: "Save investor" }));
    await waitFor(() => expect(document.querySelector(".sheet-title")).toBeNull());
  });
});

describe("pass 4: stale investor form error", () => {
  it("clears a duplicate PAN error when the PAN or entity type changes", async () => {
    await seed((e) => {
      e.addInvestor(inv("INV-OWN", "Owner Test", { maskedPan: "XXXXX0001X", panHash: "pan-" + sha256HexSync("AAAPA0001A") }));
      e.addInvestor(inv("INV-HUF", "Huf Test", { entityType: "huf" }));
    });
    const user = await start();
    const s = await openEdit(user, "Huf Test");
    const pan = s.querySelector('input[aria-label="PAN"]') as HTMLInputElement;
    await user.type(pan, "AAAPA0001A");
    await user.click(within(s).getByRole("button", { name: /Save investor|Confirm the PAN|Fix the duplicate/ }));
    expect(await within(s).findByText(/already saved for Owner Test/)).toBeTruthy();
    await user.type(pan, "B");
    expect(within(s).queryByText(/already saved for Owner Test/)).toBeNull();

    await user.clear(pan);
    await user.type(pan, "AAAPA0001A");
    await user.click(within(s).getByRole("button", { name: /Save investor|Confirm the PAN|Fix the duplicate/ }));
    expect(await within(s).findByText(/already saved for Owner Test/)).toBeTruthy();
    await user.click(within(s).getByRole("button", { name: "Individual" }));
    expect(within(s).queryByText(/already saved for Owner Test/)).toBeNull();
  });

  it("rejects a newly typed UPI ID in the bank field and keeps a saved legacy UPI value", async () => {
    await seed((e) => {
      e.addInvestor(inv("INV-L", "Legacy Ui Test", {
        banks: [
          { id: "BK-L1", bankName: "HDFC Bank", maskedAccount: "XXXX4102", asbaSupported: true, upiSupported: true },
          { id: "BK-L2", bankName: "Primary Bank", maskedAccount: "legacyui@okbank", asbaSupported: true, upiSupported: true },
        ],
        defaultBankId: "BK-L1",
      }));
    });
    const user = await start();
    const s = await openEdit(user, "Legacy Ui Test");
    const helper = document.getElementById(within(s).getByLabelText("Bank account 2 number").getAttribute("aria-describedby")!)?.textContent ?? "";
    expect(helper).toContain("Saved legacy account ••••bank");
    expect(helper).not.toContain("legacyui@okbank");
    await user.type(within(s).getByLabelText("Bank account 1 number"), "name@bank");
    expect(within(s).getByText("UPI IDs are not supported in this field. Enter a bank account number instead.")).toBeTruthy();
    expect(within(s).queryByRole("button", { name: "Confirm: save this account anyway" })).toBeNull();
    await user.click(within(s).getByRole("button", { name: /Save investor|Fix Bank/ }));
    expect(document.querySelector(".sheet-title")).not.toBeNull();
  });
});

describe("pass 4b: checker UI after a failed single-PAN save", () => {
  it("restores the checker row with the retry error visible after rollback, then saves on retry", async () => {
    const user = userEvent.setup();
    let engine!: CapitalLedgerEngine;
    let fail!: (ok: boolean) => void;
    let attempts = 0;
    const persist = () => {
      attempts += 1;
      if (attempts === 1) return new Promise<boolean>((resolve) => { fail = resolve; });
      return Promise.resolve(true);
    };
    render(<CheckerHarness onEngine={(e) => { engine = e; }} persist={persist} />);
    await user.click(await screen.findByRole("button", { name: /missing PAN/ }));
    const input = await screen.findByLabelText("PAN for Newbie Test");
    await user.type(input, "NNNPA0006N");
    await user.click(within(input.closest(".pan-entry-row") as HTMLElement).getByRole("button", { name: "Save" }));

    // The optimistic in-memory save removes the row while persistence is pending.
    await waitFor(() => expect(screen.queryByLabelText("PAN for Newbie Test")).toBeNull());
    expect(engine.panVault.has("INV-NEW")).toBe(true);

    fail(false);
    const restored = await screen.findByLabelText("PAN for Newbie Test") as HTMLInputElement;
    const row = () => screen.getByLabelText("PAN for Newbie Test").closest(".pan-entry-row") as HTMLElement;
    const error = await within(row()).findByText("Could not save the PAN on this device. Nothing was changed. Try again.");
    expect(error.classList.contains("field-error")).toBe(true);
    expect(restored.value).toBe("NNNPA0006N");
    expect(engine.panVault.has("INV-NEW")).toBe(false);
    expect(within(row()).getByRole("button", { name: "Save" })).toBeTruthy();

    await user.click(within(row()).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByLabelText("PAN for Newbie Test")).toBeNull());
    expect(attempts).toBe(2);
    expect(engine.panVault.get("INV-NEW")).toBe("NNNPA0006N");
    expect(screen.queryByText(/Could not save the PAN on this device/)).toBeNull();
  });
});
