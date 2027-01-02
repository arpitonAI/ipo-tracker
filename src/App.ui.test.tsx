// @vitest-environment jsdom
// Pass 2: real UI-level tests of the investor form (render, click, type). SYNTHETIC data only
// (fake names, fake PANs such as AAAPA0001A, fake account ids).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App from "./App";
import { CapitalLedgerEngine } from "./engine/ledger";
import { sha256HexSync } from "./engine/hash";
import { LAKH_2, LAKH_5 } from "./engine/types";
import { encryptSnapshotForLocalCache, markLocalDeviceKeyPayload, LOCAL_VAULT_KEY_STORAGE } from "./services/localState";
import { LOCAL_CACHE_KEY, sha256Hex } from "./services/firebaseSync";

type User = ReturnType<typeof userEvent.setup>;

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

async function openInvestors(user: User) {
  const buttons = await screen.findAllByRole("button", { name: /^\s*Investors\s*$/ });
  await user.click(buttons[buttons.length - 1]!);
  await screen.findByRole("button", { name: "Add investor / entity" });
}

function sheet(): HTMLElement {
  const title = document.querySelector(".sheet-title") as HTMLElement;
  return title.closest(".sheet-panel") as HTMLElement;
}

function rowOf(name: string): HTMLElement {
  const el = screen.getAllByText(name).map((n) => n.closest(".row-item")).find(Boolean);
  if (!el) throw new Error("row not found: " + name);
  return el as HTMLElement;
}

async function addInvestor(user: User, name: string, opts: { pan?: string; broker?: string; demat?: string; bank?: string; account?: string } = {}) {
  await user.click(screen.getByRole("button", { name: "Add investor / entity" }));
  const s = sheet();
  await user.type(within(s).getAllByRole("textbox")[0]!, name);
  if (opts.pan) {
    await user.type(s.querySelector('input[aria-label="PAN"]') as HTMLInputElement, opts.pan);
    const pass = s.querySelector('input[type="password"]') as HTMLInputElement | null;
    if (pass) await user.type(pass, "SyntheticVault#2026");
  }
  if (opts.broker) await user.type(within(s).getByLabelText("Demat account 1 broker"), opts.broker);
  if (opts.demat) await user.type(within(s).getByLabelText("Demat account 1 DP / client ID"), opts.demat);
  if (opts.bank) await user.type(within(s).getByLabelText("Bank account 1 name"), opts.bank);
  if (opts.account) await user.type(within(s).getByLabelText("Bank account 1 number"), opts.account);
  await user.click(within(s).getByRole("button", { name: /^(Save investor|Fix .*|Confirm the PAN.*)$/ }));
  await waitFor(() => expect(document.querySelector(".sheet-title")).toBeNull());
}

async function openEdit(user: User, name: string) {
  await user.click(rowOf(name));
  await screen.findByText("Edit investor / entity");
  return sheet();
}

async function setup() {
  const user = userEvent.setup();
  render(<App />);
  await waitFor(() => expect(document.body.textContent).toContain("IPO Tracker"));
  await openInvestors(user);
  return user;
}

describe("investor form UI (real render / click)", () => {
  it("Add Demat -> Remove -> Save keeps 1 Demat; Add blank -> Save drops it", async () => {
    const user = await setup();
    await addInvestor(user, "Advika Test", { broker: "Zerodha", demat: "1208160000000414", bank: "HDFC Bank", account: "50100123454102" });
    expect(rowOf("Advika Test").textContent).toMatch(/1 Demat/);

    let s = await openEdit(user, "Advika Test");
    await user.click(within(s).getByRole("button", { name: "Add Demat account" }));
    expect(within(s).getByText("Demat 2")).toBeTruthy();
    await user.click(within(s).getByRole("button", { name: "Remove Demat account 2" }));
    expect(within(s).queryByText("Demat 2")).toBeNull();
    await user.click(within(s).getByRole("button", { name: /^(Save investor|Fix .*|Confirm the PAN.*)$/ }));
    await waitFor(() => expect(document.querySelector(".sheet-title")).toBeNull());
    expect(rowOf("Advika Test").textContent).toMatch(/1 Demat/);

    s = await openEdit(user, "Advika Test");
    await user.click(within(s).getByRole("button", { name: "Add Demat account" }));
    await user.click(within(s).getByRole("button", { name: "Add bank account" }));
    await user.click(within(s).getByRole("button", { name: /^(Save investor|Fix .*|Confirm the PAN.*)$/ }));
    await waitFor(() => expect(document.querySelector(".sheet-title")).toBeNull());
    expect(rowOf("Advika Test").textContent).toMatch(/1 Demat/);
    expect(rowOf("Advika Test").textContent).not.toMatch(/Primary Bank/);
  });

  it("Cancel discards edits and added rows", async () => {
    const user = await setup();
    await addInvestor(user, "Advika Test", { broker: "Zerodha", demat: "1208160000000414" });
    const s = await openEdit(user, "Advika Test");
    const name = within(s).getAllByRole("textbox")[0] as HTMLInputElement;
    await user.clear(name);
    await user.type(name, "Changed Name Test");
    await user.click(within(s).getByRole("button", { name: "Add Demat account" }));
    await user.click(within(s).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.querySelector(".sheet-title")).toBeNull());
    expect(screen.queryByText("Changed Name Test")).toBeNull();
    const s2 = await openEdit(user, "Advika Test");
    expect(within(s2).queryByText("Demat 2")).toBeNull();
  });

  it("switching investor does not leak a typed vault passphrase or rows", async () => {
    const user = await setup();
    await addInvestor(user, "Advika Test", { broker: "Zerodha", demat: "1208160000000414" });
    await addInvestor(user, "Bhavna Test", { broker: "Groww", demat: "1208870000002198" });
    let s = await openEdit(user, "Advika Test");
    await user.type(s.querySelector('input[aria-label="PAN"]') as HTMLInputElement, "AAAPA0001A");
    const pass = s.querySelector('input[type="password"]') as HTMLInputElement;
    expect(pass).toBeTruthy();
    await user.type(pass, "TypedForAdvika#1");
    await user.click(within(s).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.querySelector(".sheet-title")).toBeNull());
    s = await openEdit(user, "Bhavna Test");
    await user.type(s.querySelector('input[aria-label="PAN"]') as HTMLInputElement, "BBBBP0002B");
    const pass2 = s.querySelector('input[type="password"]') as HTMLInputElement;
    expect(pass2.value).toBe("");
    expect((within(s).getAllByRole("textbox")[0] as HTMLInputElement).value).toBe("Bhavna Test");
  });

  it("Remove saved PAN is staged: Cancel keeps it, Save removes it", async () => {
    const user = await setup();
    await addInvestor(user, "Pan One Test", { pan: "AAAPA0001A", broker: "Zerodha" });
    let s = await openEdit(user, "Pan One Test");
    expect(within(s).getByText("PAN saved ✓")).toBeTruthy();
    await user.click(within(s).getByRole("button", { name: "Remove saved PAN" }));
    expect(within(s).getByText("PAN will be removed on Save")).toBeTruthy();
    await user.click(within(s).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(document.querySelector(".sheet-title")).toBeNull());
    s = await openEdit(user, "Pan One Test");
    expect(within(s).getByText("PAN saved ✓")).toBeTruthy();
    await user.click(within(s).getByRole("button", { name: "Remove saved PAN" }));
    await user.click(within(s).getByRole("button", { name: /^(Save investor|Fix .*|Confirm the PAN.*)$/ }));
    await waitFor(() => expect(document.querySelector(".sheet-title")).toBeNull());
    s = await openEdit(user, "Pan One Test");
    expect(within(s).queryByText("PAN saved ✓")).toBeNull();
  });

  it("duplicate PAN is blocked in the investor form", async () => {
    const user = await setup();
    await addInvestor(user, "Pan One Test", { pan: "AAAPA0001A" });
    await user.click(screen.getByRole("button", { name: "Add investor / entity" }));
    const s = sheet();
    await user.type(within(s).getAllByRole("textbox")[0]!, "Pan Two Test");
    await user.type(s.querySelector('input[aria-label="PAN"]') as HTMLInputElement, "AAAPA0001A");
    await user.click(within(s).getByRole("button", { name: /^(Save investor|Fix .*|Confirm the PAN.*)$/ }));
    expect((await within(s).findByText(/already saved for Pan One Test/)).textContent).toMatch(/already saved for Pan One Test/);
  });

  it("short Demat / bank IDs show an inline error instead of vanishing", async () => {
    const user = await setup();
    await user.click(screen.getByRole("button", { name: "Add investor / entity" }));
    const s = sheet();
    await user.type(within(s).getAllByRole("textbox")[0]!, "Short Id Test");
    await user.type(within(s).getByLabelText("Demat account 1 DP / client ID"), "12");
    await user.click(within(s).getByRole("button", { name: /^(Save investor|Fix .*|Confirm the PAN.*)$/ }));
    await user.click(within(s).getByRole("button", { name: "Fix Demat 1 ID before saving" }));
    expect((await within(s).findAllByRole("alert")).map((e) => e.textContent).join(" ")).toMatch(/format not recognised/);
    expect(screen.getByText("Add investor / entity", { selector: ".sheet-title" })).toBeTruthy();
    await user.clear(within(s).getByLabelText("Demat account 1 DP / client ID"));
    await user.type(within(s).getByLabelText("Bank account 1 number"), "7");
    // Pass 3 G: a short bank entry is a confirmable warning, not a hard error.
    expect((await within(s).findAllByRole("alert")).map((e) => e.textContent).join(" ")).toMatch(/doesn't look like a typical Indian bank account number/);
    await user.click(within(s).getByRole("button", { name: "Confirm the Bank 1 account warning to save" }));
    expect(document.querySelector(".sheet-title")).not.toBeNull();
    await user.click(within(s).getByRole("button", { name: "Confirm: save this account anyway" }));
    await user.click(within(s).getByRole("button", { name: "Save investor" }));
    await waitFor(() => expect(document.querySelector(".sheet-title")).toBeNull());
  });

  it("mini-cards label each Demat / bank row and the sole row offers Clear", async () => {
    const user = await setup();
    await addInvestor(user, "Advika Test", { broker: "Zerodha", demat: "1208160000000414" });
    const s = await openEdit(user, "Advika Test");
    expect(s.querySelectorAll(".account-card").length).toBe(2);
    expect(within(s).getByText("Demat 1")).toBeTruthy();
    expect(within(s).getByText("Bank 1")).toBeTruthy();
    expect(within(s).getByRole("button", { name: "Clear Demat account 1" }).textContent).toBe("Clear");
    await user.click(within(s).getByRole("button", { name: "Add Demat account" }));
    expect(within(s).getByRole("button", { name: "Remove Demat account 1" }).textContent).toMatch(/Remove/);
  });

  it("investor list never shows dummy masks and search finds any bank", async () => {
    const user = await setup();
    await addInvestor(user, "Empty Rows Test");
    await addInvestor(user, "Deepa Test", { bank: "HDFC Bank", account: "50100123454102" });
    let s = await openEdit(user, "Deepa Test");
    await user.click(within(s).getByRole("button", { name: "Add bank account" }));
    await user.type(within(s).getByLabelText("Bank account 2 name"), "Kotak Bank");
    await user.type(within(s).getByLabelText("Bank account 2 number"), "555500009999");
    await user.click(within(s).getByRole("button", { name: /^(Save investor|Fix .*|Confirm the PAN.*)$/ }));
    await waitFor(() => expect(document.querySelector(".sheet-title")).toBeNull());
    await user.click(screen.getByRole("button", { name: "Show masked IDs" }));
    const empty = rowOf("Empty Rows Test").textContent ?? "";
    expect(empty).toMatch(/0 Demat/);
    expect(empty).toMatch(/No bank saved/);
    expect(empty).not.toMatch(/\(••••\)|\(XXXXXXXX\)|DP-XXXX|Primary/);
    const search = screen.getByPlaceholderText(/Search \d+ investors/);
    await user.type(search, "kotak");
    expect(screen.queryByText("Deepa Test")).toBeTruthy();
    expect(screen.queryByText("Empty Rows Test")).toBeNull();
  });
});

describe("pass 2 UI: validation, referenced rows, manual allotment, checker PAN (seeded synthetic vault)", () => {
  const KEY = "synthetic-device-key-for-ui-tests";
  const NOW = "2027-01-01T10:00:00+05:30";
  async function seedVault() {
    const e = new CapitalLedgerEngine();
    e.addIpo({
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
    } as never);
    const base = { entityType: "individual" as const, maskedPan: "XXXXXXXXXX" };
    e.addInvestor({ ...base, id: "INV-C", fullName: "Charu Test", panHash: "no-pan-c",
      demats: [{ id: "DM-C1", broker: "Angel One", maskedDemat: "DP-XXXX3301", isPrimary: true }],
      banks: [{ id: "BK-C1", bankName: "Axis Bank", maskedAccount: "XXXX5555", asbaSupported: true, upiSupported: true }],
      defaultDematId: "DM-C1", defaultBankId: "BK-C1" });
    e.addInvestor({ ...base, id: "INV-B", fullName: "Bhavna Test", panHash: "no-pan-b",
      demats: [{ id: "DM-B1", broker: "Groww", maskedDemat: "DP-XXXX2198", isPrimary: true }, { id: "DM-B2", broker: "Upstox", maskedDemat: "DP-XXXX7777", isPrimary: false }],
      banks: [{ id: "BK-B1", bankName: "ICICI Bank", maskedAccount: "XXXX8321", asbaSupported: true, upiSupported: true }],
      defaultDematId: "DM-B1", defaultBankId: "BK-B1" });
    e.addInvestor({ ...base, id: "INV-D", fullName: "Deepa Test", panHash: "no-pan-d",
      demats: [{ id: "DM-D1", broker: "Zerodha", maskedDemat: "DP-XXXX0414", isPrimary: true }, { id: "DM-D2", broker: "Kotak Neo", maskedDemat: "DP-XXXXXXXX", isPrimary: false }],
      banks: [{ id: "BK-D1", bankName: "HDFC Bank", maskedAccount: "XXXX4102", asbaSupported: true, upiSupported: true }, { id: "BK-D2", bankName: "Kotak Bank", maskedAccount: "XXXXXXXX", asbaSupported: true, upiSupported: true }],
      defaultDematId: "DM-D1", defaultBankId: "BK-D1" });
    e.addInvestor({ ...base, id: "INV-L", fullName: "Legacy Test", panHash: "v1-pan-" + sha256HexSync("LLLPL0003X"),
      demats: [{ id: "DM-L1", broker: "Groww", maskedDemat: "DP-XXXX1212", isPrimary: true }],
      banks: [{ id: "BK-L1", bankName: "SBI", maskedAccount: "XXXX3434", asbaSupported: true, upiSupported: true }],
      defaultDematId: "DM-L1", defaultBankId: "BK-L1" });
    e.addInvestor({ ...base, id: "INV-E", fullName: "Empty Rows Test", panHash: "no-pan-e",
      demats: [{ id: "DM-E1", broker: "Primary Broker", maskedDemat: "DP-XXXXXXXX", isPrimary: true }],
      banks: [{ id: "BK-E1", bankName: "Primary Bank", maskedAccount: "XXXXXXXX", asbaSupported: true, upiSupported: true }],
      defaultDematId: "DM-E1", defaultBankId: "BK-E1" });
    for (const [applicationId, investorId, dematId, bankId] of [
      ["APP-C1", "INV-C", "DM-C1", "BK-C1"],
      ["APP-B1", "INV-B", "DM-B1", "BK-B1"],
      ["APP-E1", "INV-E", "DM-E1", "BK-E1"],
    ] as const) {
      e.createApplication({ applicationId, ipoId: "IPO-OPEN", investorId, dematId, bankId, category: "retail", lots: 1, timestamp: NOW, submitted: true });
    }
    const enc = await encryptSnapshotForLocalCache(e.exportState(), KEY, NOW);
    const marked = markLocalDeviceKeyPayload(enc.encryptedPayload);
    localStorage.setItem(LOCAL_CACHE_KEY, JSON.stringify({ revision: 0, baseRevision: 0, dirty: true, deviceId: "ui-test", updatedAt: NOW, encryptedPayload: marked, checksumSha256: await sha256Hex(marked) }));
    localStorage.setItem(LOCAL_VAULT_KEY_STORAGE, KEY);
  }

  async function seededSetup() {
    await seedVault();
    const user = userEvent.setup();
    render(<App />);
    await waitFor(() => expect(document.body.textContent).toContain("IPO Tracker"));
    await openInvestors(user);
    await screen.findByText("Charu Test");
    return user;
  }

  async function openIpoWorkspace(user: User) {
    const buttons = await screen.findAllByRole("button", { name: /^\s*IPOs\s*$/ });
    await user.click(buttons[buttons.length - 1]!);
    const card = (await screen.findAllByText("Open Synthetic IPO"))[0]!;
    await user.click(card);
    await user.click(await screen.findByRole("button", { name: "Allotments" }));
    await screen.findAllByRole("button", { name: "Manual" });
  }

  it("clearing the only Demat / bank row used by an application is blocked", async () => {
    const user = await seededSetup();
    const s = await openEdit(user, "Charu Test");
    await user.click(within(s).getByRole("button", { name: "Clear Demat account 1" }));
    expect((await within(s).findByText(/Demat account 1 is used by this investor's applications, so it cannot be cleared/))).toBeTruthy();
    expect((within(s).getByLabelText("Demat account 1 broker") as HTMLInputElement).value).toBe("Angel One");
    await user.click(within(s).getByRole("button", { name: "Clear bank account 1" }));
    expect((await within(s).findByText(/Bank account 1 is used by this investor's applications, so it cannot be cleared/))).toBeTruthy();
    expect((within(s).getByLabelText("Bank account 1 name") as HTMLInputElement).value).toBe("Axis Bank");
  });

  it("invalid PAN is rejected with an inline error and the Save button says what is wrong", async () => {
    const user = await seededSetup();
    await user.click(screen.getByRole("button", { name: "Add investor / entity" }));
    const s = sheet();
    await user.type(within(s).getAllByRole("textbox")[0]!, "Wrong Pan Test");
    await user.type(s.querySelector('input[aria-label="PAN"]') as HTMLInputElement, "abc123");
    expect((await within(s).findByText(/PAN must be exactly 10 characters/))).toBeTruthy();
    await user.click(within(s).getByRole("button", { name: "Fix the PAN before saving" }));
    expect(document.querySelector(".sheet-title")).not.toBeNull();
    expect(screen.queryByText("Wrong Pan Test", { selector: ".investor-name" })).toBeNull();
  });

  it("invalid Demat ID is rejected and a pasted ID with spaces is accepted with an NSDL/CDSL hint", async () => {
    const user = await seededSetup();
    await user.click(screen.getByRole("button", { name: "Add investor / entity" }));
    const s = sheet();
    await user.type(within(s).getAllByRole("textbox")[0]!, "Wrong Demat Test");
    const dp = within(s).getByLabelText("Demat account 1 DP / client ID");
    await user.type(dp, "IN3001231234");
    expect((await within(s).findByText(/Demat \/ BO ID format not recognised/))).toBeTruthy();
    await user.click(within(s).getByRole("button", { name: "Fix Demat 1 ID before saving" }));
    expect(document.querySelector(".sheet-title")).not.toBeNull();
    await user.clear(dp);
    await user.type(dp, "IN 300123 12345678");
    expect(await within(s).findByText("NSDL")).toBeTruthy();
    await user.click(within(s).getByRole("button", { name: "Save investor" }));
    await waitFor(() => expect(document.querySelector(".sheet-title")).toBeNull());
    expect(rowOf("Wrong Demat Test").textContent).toMatch(/1 Demat/);
  });

  it("PAN whose 4th letter does not match the Entity type needs one explicit confirmation", async () => {
    const user = await seededSetup();
    await user.click(screen.getByRole("button", { name: "Add investor / entity" }));
    const s = sheet();
    await user.type(within(s).getAllByRole("textbox")[0]!, "Mismatch Huf Test");
    await user.click(within(s).getByRole("button", { name: "HUF" }));
    await user.type(s.querySelector('input[aria-label="PAN"]') as HTMLInputElement, "AAAAP0009A");
    expect(await within(s).findByText(/Entity type is HUF/)).toBeTruthy();
    await user.click(within(s).getByRole("button", { name: "Confirm the PAN / Entity type warning to save" }));
    expect(document.querySelector(".sheet-title")).not.toBeNull();
    await user.click(within(s).getByRole("button", { name: "Confirm: save this PAN anyway" }));
    const pass = s.querySelector('input[type="password"]') as HTMLInputElement | null;
    if (pass) await user.type(pass, "SyntheticVault#2026");
    await user.click(within(s).getByRole("button", { name: "Save investor" }));
    await waitFor(() => expect(document.querySelector(".sheet-title")).toBeNull());
    expect(screen.getByText("Mismatch Huf Test")).toBeTruthy();
  });

  it("duplicate of a legacy v1-pan- hash is blocked in the investor form", async () => {
    const user = await seededSetup();
    await user.click(screen.getByRole("button", { name: "Add investor / entity" }));
    const s = sheet();
    await user.type(within(s).getAllByRole("textbox")[0]!, "Legacy Dup Test");
    await user.type(s.querySelector('input[aria-label="PAN"]') as HTMLInputElement, "LLLPL0003X");
    await user.click(within(s).getByRole("button", { name: "Save investor" }));
    expect(await within(s).findByText(/already saved for Legacy Test/)).toBeTruthy();
  });

  it("broker-only Demat and bank without number never show dummy masks, even in the edit form", async () => {
    const user = await seededSetup();
    await user.click(screen.getByRole("button", { name: "Show masked IDs" }));
    const deepa = rowOf("Deepa Test").textContent ?? "";
    expect(deepa).toMatch(/Kotak Neo/);
    expect(deepa).not.toMatch(/DP-XXXXXXXX/);
    const empty = rowOf("Empty Rows Test").textContent ?? "";
    expect(empty).toMatch(/No bank saved/);
    expect(empty).not.toMatch(/\(XXXXXXXX\)|\(••••\)|Primary/);
    const s = await openEdit(user, "Deepa Test");
    const ph2 = (within(s).getByLabelText("Demat account 2 DP / client ID") as HTMLInputElement).placeholder;
    expect(ph2).not.toMatch(/DP-XXXXXXXX/);
    const bk2 = (within(s).getByLabelText("Bank account 2 number") as HTMLInputElement).placeholder;
    expect(bk2).not.toMatch(/XXXXXXXX/);
  });

  it("backdrop tap clears a typed vault passphrase before the next investor is opened", async () => {
    const user = await seededSetup();
    let s = await openEdit(user, "Charu Test");
    await user.type(s.querySelector('input[aria-label="PAN"]') as HTMLInputElement, "CCCCP0004C");
    await user.type(s.querySelector('input[type="password"]') as HTMLInputElement, "TypedForCharu#1");
    await user.click(document.querySelector(".sheet-backdrop") as HTMLElement);
    await waitFor(() => expect(document.querySelector(".sheet-title")).toBeNull());
    s = await openEdit(user, "Bhavna Test");
    await user.type(s.querySelector('input[aria-label="PAN"]') as HTMLInputElement, "BBBBP0005B");
    expect((s.querySelector('input[type="password"]') as HTMLInputElement).value).toBe("");
  });

  it("Manual allotment: status comes from the application, shares disabled for Not allotted, errors shown inside the sheet", async () => {
    const user = await seededSetup();
    await openIpoWorkspace(user);
    const manualFor = (name: string) => {
      const row = screen.getAllByText(name).map((n) => n.closest(".row-item")).find((r) => r && within(r as HTMLElement).queryByRole("button", { name: "Manual" }));
      if (!row) throw new Error("manual row " + name);
      return within(row as HTMLElement).getByRole("button", { name: "Manual" });
    };
    // Bhavna's application is not checked -> default Allotted; save with empty shares shows error inside sheet
    await user.click(manualFor("Charu Test"));
    let dlg = await screen.findByRole("dialog", { name: "Manual allotment entry" });
    await user.click(within(dlg).getByRole("button", { name: "Save allotment" }));
    const err = await within(dlg).findByRole("alert");
    expect(err.textContent).toMatch(/allotted shares/i);
    await user.click(within(dlg).getByRole("button", { name: /^Not allotted$/ }));
    expect((within(dlg).getByLabelText("Allotted shares") as HTMLInputElement).disabled).toBe(true);
    await user.click(within(dlg).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Manual allotment entry" })).toBeNull());
    // Reopening another application must not inherit "Not allotted"
    await user.click(manualFor("Bhavna Test"));
    dlg = await screen.findByRole("dialog", { name: "Manual allotment entry" });
    expect((within(dlg).getByLabelText("Allotted shares") as HTMLInputElement).disabled).toBe(false);
    expect(within(dlg).queryByRole("alert")).toBeNull();
  });

  it("application rows never show the placeholder bank label", async () => {
    const user = await seededSetup();
    await openIpoWorkspace(user);
    const txt = document.body.textContent ?? "";
    expect(txt).not.toMatch(/Primary Bank/);
    expect(txt).toMatch(/No bank saved/);
  });
});
