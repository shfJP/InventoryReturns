import assert from "node:assert/strict";
import { test } from "node:test";
import { excludeReservedReconciliation, matchedQueueRows, scopeReconciliation } from "./reconciliation-scope";
import type { OwnerReconciliationResult, OwnerReconciliationRow, MissingReftabAssetRow } from "./owner-reconciliation";

function owner(id: string, name: string, raw: string) {
  return { id, assetTag: id, ninjaOwnerRaw: raw,
    ninjaDevice: { id, systemName: name, netbiosName: null, dnsName: null } } as OwnerReconciliationRow;
}
function missing(id: string, name: string, raw: string) {
  return owner(id, name, raw) as unknown as MissingReftabAssetRow;
}

test("existing queue entries account for each manual item once, including rematched assets", () => {
  const manual = scopeReconciliation({
    rows: [owner("asset-1", "PC", "alice"), owner("auto", "PC-LT", "bob")],
    missingReftabRows: [missing("device-2", "PC", "alice"), missing("open", "PC", "bob")],
    reportItems: [], summary: {},
  } as unknown as OwnerReconciliationResult, false);
  assert.deepEqual(matchedQueueRows(manual, [
    { ninjaDeviceId: "former-device", assetTag: "asset-1" },
    { ninjaDeviceId: "asset-1", assetTag: "asset-1" },
    { ninjaDeviceId: "device-2", assetTag: "former-tag" },
    { ninjaDeviceId: "auto", assetTag: "auto" },
  ]), { mismatches: ["asset-1"], missing: ["device-2"] });
});

test("saved approvals leave review and all remediation counts without changing the source snapshot", () => {
  const result = {
    rows: [owner("saved-owner", "PC", "alice"), owner("open-owner", "PC", "bob")],
    missingReftabRows: [
      { ...missing("saved-import", "PC", "unknown"), ownerStatus: "unresolved" },
      { ...missing("open-import", "PC", "former"), ownerStatus: "inactive" },
    ],
    reportItems: [
      { ninjaDeviceId: "saved-owner", status: "Owner mismatch" },
      { ninjaDeviceId: "open-owner", status: "Owner mismatch" },
      { ninjaDeviceId: "saved-import", status: "Missing from Reftab" },
      { ninjaDeviceId: "open-import", status: "Missing from Reftab" },
      { ninjaDeviceId: null, status: "Missing from Ninja" },
    ],
    summary: { mismatchCount: 2, missingReftabCount: 2, unresolvedNinjaOwnerCount: 1, inactiveNinjaOwnerCount: 1 },
  } as OwnerReconciliationResult;
  const filtered = excludeReservedReconciliation(result, new Set(["saved-owner", "saved-import"]));
  assert.equal(filtered.summary.mismatchCount, 1);
  assert.equal(filtered.summary.missingReftabCount, 1);
  assert.equal(filtered.summary.unresolvedNinjaOwnerCount, 0);
  assert.equal(filtered.summary.inactiveNinjaOwnerCount, 1);
  assert.equal(filtered.reportItems.length, 3);
  assert.equal(result.rows.length, 2);
  assert.equal(result.missingReftabRows.length, 2);
});

test("an approved asset remains reserved when a sync changes its NinjaOne match", () => {
  const result = {
    rows: [{ ...owner("new-device", "PC", "alice"), assetTag: "approved-asset" }],
    missingReftabRows: [{ ...missing("other-device", "PC", "alice"), assetTag: "approved-asset" }],
    reportItems: [{ assetTag: "approved-asset", ninjaDeviceId: "new-device", status: "Owner mismatch" }],
    summary: {},
  } as unknown as OwnerReconciliationResult;
  const filtered = excludeReservedReconciliation(result, new Set(["old-device"]), new Set(["approved-asset"]));
  assert.equal(filtered.rows.length, 0);
  assert.equal(filtered.missingReftabRows.length, 0);
  assert.equal(filtered.reportItems.length, 0);
  assert.equal(filtered.summary.mismatchCount, 0);
  assert.equal(filtered.summary.missingReftabCount, 0);
});

test("manual and automation queues partition eligible policies without losing ordinary laptop imports", () => {
  const result: OwnerReconciliationResult = {
    rows: [owner("house", "SH-PC", "7HILLS\\House"), owner("lt", "SH-Lt", "alice"), owner("manual", "SH-PC", "bob")],
    missingReftabRows: [missing("house-import", "SH-PC", "7HILLS\\House"), missing("lt-import", "SH-LT", "alice")],
    reportItems: ["house", "lt", "manual", "house-import", "lt-import"].map((id) => ({
      assetTag: id, ninjaDeviceId: id, status: "Owner mismatch", serial: null, title: null,
    })),
    summary: { equipmentCount: 3, ninjaDeviceCount: 5, matchedDeviceCount: 3, missingReftabCount: 2,
      mismatchCount: 3, missingNinjaOwnerCount: 0, unresolvedNinjaOwnerCount: 0, inactiveNinjaOwnerCount: 0, alreadyMatchedOwnerCount: 0 },
  };
  const manual = scopeReconciliation(result, false);
  const automated = scopeReconciliation(result, true);
  assert.deepEqual(manual.rows.map((row) => row.id), ["manual"]);
  assert.deepEqual(manual.missingReftabRows.map((row) => row.id), ["lt-import"]);
  assert.equal(manual.summary.mismatchCount, 1);
  assert.equal(manual.summary.missingReftabCount, 1);
  assert.deepEqual(automated.rows.map((row) => row.id), ["house", "lt"]);
  assert.equal(automated.summary.missingReftabCount, 1);
  assert.equal(manual.reportItems.length + automated.reportItems.length, result.reportItems.length);
  assert.equal(result.rows.length, 3, "full inventory remains available for exports and write validation");
});

test("a House laptop uses the IT Help policy before the laptop owner policy", () => {
  const result = { rows: [owner("house-lt", "SH-LT", "7HILLS\\House")],
    missingReftabRows: [], reportItems: [], summary: {} } as unknown as OwnerReconciliationResult;
  assert.equal(scopeReconciliation(result, true).rows.length, 1);
  assert.equal(scopeReconciliation(result, false).rows.length, 0);
});

test("missing desktops and laptops with active owners leave manual review after six months offline", () => {
  const row = missing("C3RJSG3", "VPEIXOTO-LT", "7HILLS\\VBaluik");
  const laptop = { ...row, ownerStatus: "active" as const,
    ninjaOwner: { employeeId: "AHIX", displayName: "Victoria", email: "vbaluik@example.test", upn: null, isActive: true },
    ninjaDevice: { ...row.ninjaDevice, offline: true, lastContact: new Date(Date.now() - 200 * 86400000).toISOString() } };
  const others = [
    { ...laptop.ninjaDevice, id: "recent", lastContact: new Date().toISOString() },
    { ...laptop.ninjaDevice, id: "online", offline: false },
    { ...laptop.ninjaDevice, id: "desktop", systemName: "FRONT-DT" },
  ].map(ninjaDevice => ({ ...laptop, id: ninjaDevice.id, ninjaDevice }));
  const result: OwnerReconciliationResult = { rows: [], missingReftabRows: [laptop, ...others], reportItems: [], summary: {
    equipmentCount: 0, ninjaDeviceCount: 4, matchedDeviceCount: 0, missingReftabCount: 4, mismatchCount: 0,
    missingNinjaOwnerCount: 0, unresolvedNinjaOwnerCount: 0, inactiveNinjaOwnerCount: 0, alreadyMatchedOwnerCount: 0,
  } };
  const automation = scopeReconciliation(result, true);
  assert.deepEqual(automation.missingReftabRows.map(item => item.id), ["C3RJSG3", "desktop"]);
  assert.equal(scopeReconciliation(result, false).summary.missingReftabCount, 2);
});

test("no owner signal has its own queue and does not count as missing Reftab in manual review", () => {
  const missingSignal = { ...missing("no-signal-import", "PC", ""), ownerStatus: "missing" as const };
  const unresolved = { ...missing("unresolved-import", "PC", "unknown"), ownerStatus: "unresolved" as const };
  const inactive = { ...missing("inactive-import", "PC", "former"), ownerStatus: "inactive" as const };
  const result = {
    rows: [owner("manual", "PC", "bob"), owner("auto", "PC-LT", "alice")],
    missingReftabRows: [missingSignal, unresolved, inactive],
    reportItems: [
      { assetTag: "matched-no-signal", ninjaDeviceId: "matched-no-signal", status: "No owner signal" },
      { assetTag: "no-signal-import", ninjaDeviceId: "no-signal-import", status: "Missing from Reftab" },
      { assetTag: "unresolved-import", ninjaDeviceId: "unresolved-import", status: "Missing from Reftab" },
      { assetTag: "inactive-import", ninjaDeviceId: "inactive-import", status: "Missing from Reftab" },
      { assetTag: "manual", ninjaDeviceId: "manual", status: "Owner mismatch" },
      { assetTag: "auto", ninjaDeviceId: "auto", status: "Owner mismatch" },
      { assetTag: "not-in-ninja", ninjaDeviceId: null, status: "Missing from Ninja" },
    ],
    summary: { missingNinjaOwnerCount: 2, missingReftabCount: 3, mismatchCount: 2 },
  } as OwnerReconciliationResult;
  const manual = scopeReconciliation(result, false);
  const automated = scopeReconciliation(result, true);
  const noSignal = scopeReconciliation(result, "no-owner-signal");
  assert.deepEqual(manual.missingReftabRows.map((row) => row.id), ["unresolved-import", "inactive-import"]);
  assert.equal(manual.summary.missingReftabCount, 2);
  assert.equal(manual.summary.missingNinjaOwnerCount, 0);
  assert.equal(automated.summary.missingNinjaOwnerCount, 0);
  assert.deepEqual(noSignal.reportItems.map((row) => row.ninjaDeviceId), ["matched-no-signal", "no-signal-import"]);
  assert.equal(noSignal.summary.missingNinjaOwnerCount, 2);
  assert.equal(noSignal.summary.missingReftabCount, 1);
  assert.equal(noSignal.rows.length, 0);
  assert.equal(manual.reportItems.length + automated.reportItems.length + noSignal.reportItems.length, result.reportItems.length);
  assert.equal(result.summary.missingReftabCount, 3, "full inventory totals remain intact for export");
});
