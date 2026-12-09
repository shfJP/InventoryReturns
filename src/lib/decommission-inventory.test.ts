import assert from "node:assert/strict";
import { test } from "node:test";
import { REFTAB_DECOMMISSIONED_IDENTIFIERS } from "./decommission-policy";

test("synced retirements drop out of review and export totals, including unassigned Reftab assets", async (t) => {
  const globals = globalThis as unknown as { prisma?: unknown };
  const previous = globals.prisma;
  t.after(() => { globals.prisma = previous; });
  let snapshot: string | undefined;
  let approvalStatus = "DECOMMISSIONED";
  const device = (id: string, serialNumber: string) => ({
    id, systemName: `device-${id}`, detailsJson: JSON.stringify({ serialNumber }), loginObservations: [],
  });
  globals.prisma = {
    reconciliationJob: { findMany: async () => [] },
    appSetting: {
      upsert: async ({ where, update }: { where: { key: string }; update: { value: string } }) => {
        assert.equal(where.key, REFTAB_DECOMMISSIONED_IDENTIFIERS);
        snapshot = update.value;
      },
      findUnique: async () => snapshot ? { value: snapshot } : null,
    },
    ninjaOneDevice: { findMany: async () => [
      device("1", "5DMSGL3"), { ...device("2", "NINJATAG"), approvalStatus }, device("3", "CONTROL"),
    ] },
    hardwareDecommission: { findMany: async () => [] }, user: { findMany: async () => [] },
    unresolvedCollection: { findMany: async () => [] }, equipmentAssignment: { findMany: async () => [] },
  };
  const { syncReftabDecommissionedAssets } = await import("./ref-tab");
  const { getOwnerReconciliationResult } = await import("./owner-reconciliation");
  const { summarizeReconciliation } = await import("./reconciliation-report");
  let simulateTimeout = false;
  let retired = true;
  t.mock.method(globalThis, "fetch", async (value: string) => {
    const url = new URL(value);
    if (url.pathname.endsWith("/status")) return Response.json([{ statid: 7, name: "Decommissioned" }]);
    assert.ok(url.pathname.endsWith("/assets"));
    assert.equal(url.searchParams.get("status"), "7");
    assert.equal(url.searchParams.has("loan"), false);
    if (url.searchParams.get("offset") !== "0") {
      if (simulateTimeout) throw new Error("catalog read timed out");
      return Response.json([]);
    }
    return Response.json(retired ? [{ aid: "000001", statid: 7, details: { "Service Tag": "5dmsgl3" } }] : []);
  });
  await syncReftabDecommissionedAssets();
  assert.deepEqual(JSON.parse(snapshot!), ["000001", "5dmsgl3"]);
  const list = await getOwnerReconciliationResult();
  assert.deepEqual(list.missingReftabRows.map(row => row.assetTag), ["CONTROL"]);
  assert.equal(list.summary.missingReftabCount, 1);
  const totals = summarizeReconciliation(list.reportItems, [], new Date());
  assert.equal(totals.missingReftab, 1);
  assert.equal(totals.outstanding, 1);
  simulateTimeout = true;
  await assert.rejects(syncReftabDecommissionedAssets, /timed out/);
  assert.equal((await getOwnerReconciliationResult()).summary.missingReftabCount, 1);
  retired = false;
  approvalStatus = "APPROVED";
  await syncReftabDecommissionedAssets();
  assert.equal((await getOwnerReconciliationResult()).summary.missingReftabCount, 3);
});
