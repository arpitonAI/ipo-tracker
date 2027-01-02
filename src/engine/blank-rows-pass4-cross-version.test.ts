import { describe, expect, it } from "vitest";
import fs from "node:fs";
import { CapitalLedgerEngine as NewEngine } from "./ledger";
import { CapitalLedgerEngine as OldEngine } from "/workspace/ipo-tracker-old-86e3c1f/src/engine/ledger";
import { buildCloudVaultDocument as buildNew, decryptCloudVaultDocument as decryptNew } from "../services/firebaseSync";
import { buildCloudVaultDocument as buildOld, decryptCloudVaultDocument as decryptOld } from "/workspace/ipo-tracker-old-86e3c1f/src/services/firebaseSync";
import { decryptLocalCacheSnapshot } from "../services/localState";

const seed = JSON.parse(fs.readFileSync("/workspace/ipo-tracker-review/smoke/blank-row-fixes-pass4/seed-cache.json", "utf8"));
const PASS = "SyntheticVault#2026";

function accountView(snap: any) {
  return snap.investors.map((i: any) => ({
    id: i.id,
    demats: i.demats.map((d: any) => ({ id: d.id, broker: d.broker, maskedDemat: d.maskedDemat })),
    banks: i.banks.map((b: any) => ({ id: b.id, bankName: b.bankName, maskedAccount: b.maskedAccount })),
    defaultDematId: i.defaultDematId,
    defaultBankId: i.defaultBankId,
  }));
}

describe("pass 4 cross-version cloud document round trip", () => {
  it("old and new cloud serialisation keep every Demat/bank row, id and mask", async () => {
    const snap = await decryptLocalCacheSnapshot(JSON.parse(seed.cache), seed.key);
    const before = accountView(snap);
    const docNew = await buildNew({ snapshot: snap, passphrase: PASS, revision: 3, deviceId: "synthetic-device", nowIso: "2027-01-02T10:00:00.000Z" });
    const fromNewByOld = await decryptOld(docNew, PASS);
    const fromNewByNew = await decryptNew(docNew, PASS);
    expect(accountView(fromNewByOld)).toEqual(before);
    expect(accountView(fromNewByNew)).toEqual(before);

    const docOld = await buildOld({ snapshot: snap, passphrase: PASS, revision: 4, deviceId: "synthetic-device", nowIso: "2027-01-02T10:00:00.000Z" });
    const fromOldByNew = await decryptNew(docOld, PASS);
    const fromOldByOld = await decryptOld(docOld, PASS);
    expect(accountView(fromOldByNew)).toEqual(before);
    expect(accountView(fromOldByOld)).toEqual(before);

    const oldEngine = new OldEngine();
    oldEngine.restoreState(fromNewByOld);
    const newEngine = new NewEngine();
    newEngine.restoreState(fromOldByNew);
    expect(accountView(oldEngine.exportState()).map((x: any) => x.demats.map((d: any) => d.id))).toEqual(before.map((x: any) => x.demats.map((d: any) => d.id)));
    expect(accountView(newEngine.exportState()).map((x: any) => x.banks.map((b: any) => b.id))).toEqual(before.map((x: any) => x.banks.map((b: any) => b.id)));
    const legacy = oldEngine.exportState().investors.find((i: any) => i.id === "INV-G");
    expect(legacy!.banks.find((b: any) => b.id === "BK-G2")!.maskedAccount).toBe("legacyseed@okbank");
    const advikaOld = oldEngine.exportState().investors.find((i: any) => i.id === "INV-SEED-A");
    expect(advikaOld!.demats.map((d: any) => d.id)).toEqual(["DM-A2", "DM-A1"]);
    expect(advikaOld!.demats[0].maskedDemat).toBe("DP-XXXXXXXX");
  });
});
