import assert from "node:assert/strict";
import { after, before, beforeEach, test, type TestContext } from "node:test";

type Fields = Record<string, unknown>;
let service: typeof import("./hardware-decommission");
const globals = globalThis as unknown as { prisma?: unknown };
const originalPrisma = globals.prisma;
let saved: Fields | null;
let audits: Fields[];
let live: Fields;
let syncedOwner: string | null;
let syncedName: string;
const directoryOwner = { employeeId: "EMP1", displayName: "Test Owner", email: "owner@example.test", upn: null, isActive: true };
let directoryUsers: typeof directoryOwner[];
let confirmedLoan: boolean;
let closesLoanOnDecommission: boolean;
let loanSubmitted: boolean;
let createdAsset: Fields | null;
let reftabWrites: number;
let labels: Fields[];
let ninjaWrites: number;
let localDeletes: number;
let reftabOutcome: "success" | "timeout" | "bad notes" | "rejected";
let ninjaOutcome: "success" | "timeout" | "rejected" | "server error";
let failAuditStart: boolean;
let failLocalSave: boolean;
const actor = { actorEmployeeId: "IT123", actorName: "IT Reviewer", actorEmail: "it@example.test" };
const input = { ninjaDeviceId: "123", assetTag: "FRXN7Y2", categoryId: "456" };
const device = {
  id: "123", displayName: "BDOUCETTE-LT550", systemName: "BDOUCETTE-LT550",
  detailsJson: JSON.stringify({ serialNumber: "FRXN7Y2", model: "Latitude 550" }),
  offline: true, lastContact: "2024-04-11T15:38:00Z", lastUpdate: "2026-11-11T12:00:00Z",
  likelyUser: null, loginObservations: [],
};
function matches(where: Fields): boolean {
  if (!saved) return false;
  return Object.entries(where).every(([key, value]) => {
    if (value && typeof value === "object") {
      const condition = value as { in?: unknown[]; not?: unknown };
      return condition.in ? condition.in.includes(saved![key]) : saved![key] !== condition.not;
    }
    return saved![key] === value;
  });
}
function record(): Fields {
  assert.ok(saved);
  return saved;
}
function id(): string { return String(record().id); }
const workflowModel = {
  findUnique: async ({ where }: { where: Fields }) => matches(where) ? { ...saved } : null,
  findUniqueOrThrow: async ({ where }: { where: Fields }) => {
    assert.ok(matches(where)); return { ...saved };
  },
  findMany: async ({ where }: { where?: Fields } = {}) => saved && (!where || matches(where)) ? [{ ...saved }] : [],
  create: async ({ data }: { data: Fields }) => {
    if (saved) throw new Error("unique constraint prevents duplicate workflow");
    saved = { createdAt: new Date(), ...data }; return { ...saved };
  },
  update: async ({ data }: { data: Fields }) => {
    if (failLocalSave) throw new Error("local database failure");
    Object.assign(record(), data); return { ...saved };
  },
  updateMany: async ({ where, data }: { where: Fields; data: Fields }) => {
    if (!matches(where)) return { count: 0 };
    Object.assign(record(), data); return { count: 1 };
  },
};
const auditModel = {
  findFirstOrThrow: async ({ where }: { where: Fields }) => {
    const audit = audits.find(entry => Object.entries(where).every(([key, value]) => entry[key] === value));
    assert.ok(audit); return audit;
  },
  create: async ({ data }: { data: Fields }) => {
    if (failAuditStart) throw new Error("audit unavailable");
    const entry = { id: `audit-${audits.length}`, ...data };
    audits.push(entry); return entry;
  },
  update: async ({ where, data }: { where: { id: string }; data: Fields }) => {
    const entry = audits.find((item) => item.id === where.id)!; Object.assign(entry, data); return entry;
  },
};
before(async () => {
  const models = {
    hardwareDecommission: workflowModel, reconciliationAudit: auditModel,
    reconciliationJob: { findMany: async () => [], findUniqueOrThrow: async ({ where }: { where: Fields }) => {
      assert.equal(where.id, "queued");
      return { recipientEmail: directoryOwner.email };
    } },
    equipmentAssignment: { findMany: async () => [] },
    unresolvedCollection: { findMany: async () => [] },
    user: { findMany: async () => directoryUsers },
    ninjaOneDevice: {
      findMany: async () => [{ ...device, systemName: syncedName, likelyUser: syncedOwner }],
      deleteMany: async () => { localDeletes++; return { count: 1 }; },
    },
    appSetting: { findUnique: async () => null, upsert: async () => ({ count: 1 }) },
  };
  globals.prisma = {
    ...models,
    $transaction: async (callback: (tx: unknown) => Promise<unknown>) => {
      const oldRecord = saved ? { ...saved } : null;
      const oldAudits = audits.map((entry) => ({ ...entry }));
      try { return await callback(models); }
      catch (error) { saved = oldRecord; audits = oldAudits; throw error; }
    },
  };
  Object.assign(process.env, {
    NINJAONE_BASE_URL: "https://ninjaone.workflow.test", NINJAONE_CLIENT_ID: "test", NINJAONE_CLIENT_SECRET: "test",
    NINJAONE_SCOPE: "monitoring management",
    REF_TAB_API_URL: "https://reftab.workflow.test/api", REF_TAB_API_PUBLIC_KEY: "test", REF_TAB_API_SECRET_KEY: "test",
    REF_TAB_CREATE_ASSET_ENDPOINT: "assets", REF_TAB_CREATE_ASSET_LOCATION_ID: "67497",
    REF_TAB_CREATE_ASSET_SERVICE_TAG_FIELD: "Service Tag", REF_TAB_CREATE_ASSET_EXPRESS_CODE_FIELD: "Express Code",
  });
  service = await import("./hardware-decommission");
});
after(() => { if (originalPrisma === undefined) delete globals.prisma; else globals.prisma = originalPrisma; });
beforeEach((context) => {
  const t = context as TestContext;
  saved = null; audits = []; createdAsset = null;
  syncedOwner = null;
  syncedName = device.systemName;
  directoryUsers = [];
  confirmedLoan = true;
  closesLoanOnDecommission = false;
  loanSubmitted = false;
  labels = [{ statid: 9, name: "Decommissioned" }];
  reftabWrites = 0; ninjaWrites = 0; localDeletes = 0;
  live = { id: 123, uid: "stable-uid", offline: true, lastContact: 1712849880, approvalStatus: "APPROVED" };
  reftabOutcome = "success"; ninjaOutcome = "success"; failAuditStart = false; failLocalSave = false;
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (value: string | URL, init?: RequestInit) => {
    const url = new URL(value);
    if (url.origin === "https://ninjaone.workflow.test") {
      if (url.pathname === "/ws/oauth/token") {
        assert.equal(new URLSearchParams(String(init?.body)).get("scope"), "monitoring management");
        return Response.json({ access_token: "mock-token" });
      }
      assert.equal((init?.headers as Record<string, string>).Authorization, "Bearer mock-token");
      if (url.pathname === "/api/v2/device/123") return Response.json(live);
      if (url.pathname === "/api/v2/device/123/last-logged-on-user") return Response.json({ userName: syncedOwner });
      assert.equal(url.pathname, "/api/v2/device/123/decommission");
      assert.equal(init?.method, "POST");
      assert.equal(record().status, "REMOVING");
      assert.equal(audits.at(-1)?.status, "PENDING");
      ninjaWrites++;
      if (ninjaOutcome === "timeout") throw new Error("connection lost");
      if (ninjaOutcome === "rejected") return new Response("Forbidden", { status: 403 });
      if (ninjaOutcome === "server error") return new Response("Server error", { status: 500 });
      live.approvalStatus = "DECOMMISSIONED";
      return new Response(null, { status: 204 });
    }
    assert.equal(url.origin, "https://reftab.workflow.test");
    if (url.pathname === "/api/status") return Response.json(labels);
    if (url.pathname === "/api/categories") return Response.json([{ cid: 10, name: "Decomissioned Laptop" }, { cid: 18, name: "Laptop" }, { cid: 19, name: "Desktop" }]);
    if (url.pathname === "/api/loanees") return Response.json([{ lnid: 25, email: directoryOwner.email }]);
    if (url.pathname === "/api/loans") {
      if (init?.method === "POST") {
        assert.ok(createdAsset);
        assert.equal(JSON.parse(String(init.body)).lnid, 25);
        loanSubmitted = true;
        return Response.json({ lid: 789 });
      }
      assert.equal(init?.method, "GET");
      assert.ok(loanSubmitted);
      return Response.json(confirmedLoan ? [{ lid: 789, lnid: 25, aids: [input.assetTag], status: "out" }] : []);
    }
    if (url.pathname === "/api/assets/FRXN7Y2" && init?.method === "PUT") {
      assert.ok(loanSubmitted && confirmedLoan && createdAsset);
      const update = JSON.parse(String(init.body));
      assert.equal(update.statid, 9);
      Object.assign(createdAsset, { status: { name: "Decommissioned" }, notes: update.notes });
      if (closesLoanOnDecommission) confirmedLoan = false;
      return Response.json(createdAsset);
    }
    if (url.pathname === "/api/assets/FRXN7Y2") return createdAsset ? Response.json(createdAsset) : new Response("", { status: 404 });
    assert.equal(url.pathname, "/api/assets");
    assert.equal(init?.method, "POST");
    assert.equal(record().status, "CREATING");
    assert.equal(audits.at(-1)?.status, "PENDING");
    reftabWrites++;
    if (reftabOutcome === "rejected") return new Response("Validation failed", { status: 400 });
    const body = JSON.parse(String(init?.body));
    assert.equal(body.cid, Number(record().categoryId));
    createdAsset = { aid: body.aid, status: { name: body.statid === 9 ? "Decommissioned" : "Available" }, notes: reftabOutcome === "bad notes" ? "truncated" : body.notes };
    if (reftabOutcome === "timeout") throw new Error("connection lost after creation");
    return Response.json({ aid: body.aid });
  });
});

test("automatic offline laptop imports into Laptop and waits for visual confirmation", async () => {
  syncedOwner = "7HILLS\\former";
  live.systemName = device.systemName;
  const auto = { ...actor, actorEmployeeId: "system:offline-device-decommission", jobId: "queued" };
  await service.startHardwareDecommission({ ...input, categoryId: "Laptop" }, auto);
  assert.equal(record().status, "AWAITING_CONFIRMATION");
  assert.equal(record().categoryId, "18");
  assert.equal(audits[0].jobId, "queued");
  assert.equal(audits[0].actorEmployeeId, auto.actorEmployeeId);
  assert.equal(reftabWrites, 1);
  assert.equal(ninjaWrites, 0);
});

for (const verifyLoan of [true, false]) {
  test(`automatic offline laptop with a directory owner requires verified checkout: ${verifyLoan}`, async () => {
    syncedOwner = "7HILLS\\Owner";
    directoryUsers = [directoryOwner];
    live.systemName = device.systemName;
    confirmedLoan = verifyLoan;
    const auto = { ...actor, actorEmployeeId: "system:offline-device-decommission" };
    const queued = { ...input, categoryId: "Laptop", expectedRecipientEmail: directoryOwner.email };
    await assert.rejects(service.startHardwareDecommission({ ...queued, expectedRecipientEmail: "old@example.test" }, auto), /directory owner changed/);
    assert.equal(reftabWrites, 0);
    const run = service.startHardwareDecommission(queued, auto);
    if (verifyLoan) {
      await run;
      assert.equal(record().status, "AWAITING_CONFIRMATION");
      assert.equal(audits[0].proposedOwnerEmployeeId, directoryOwner.employeeId);
      assert.equal(createdAsset?.notes, record().assetNotes);
      assert.ok(String(createdAsset?.notes).includes("Item never checked back in but was offline over 1 year. Likely loaned an older laptop during COVID that was never returned or returned and scrapped for parts or recycled."));
    } else {
      await assert.rejects(run, /not confirmed exactly one active loan/);
      assert.equal(record().status, "REVIEW_REQUIRED");
      assert.deepEqual(createdAsset?.status, { name: "Available" });
    }
    assert.equal(loanSubmitted, true);
    assert.equal(ninjaWrites, 0);
  });
}

test("a desktop offline for seven months is checked out and decommissioned with its loan open", async () => {
  syncedOwner = "7HILLS\\Owner";
  syncedName = "OWNER-DT";
  directoryUsers = [directoryOwner];
  Object.assign(live, { systemName: syncedName, ownerEmail: directoryOwner.email,
    lastLoggedOnUser: { userName: "7HILLS\\Other" }, lastContact: new Date(Date.now() - 210 * 86400000).toISOString() });
  const auto = { ...actor, actorEmployeeId: "system:offline-device-decommission", jobId: "queued" };
  const decision = { ...input, categoryId: "Desktop", expectedRecipientEmail: directoryOwner.email };
  await assert.rejects(service.startHardwareDecommission(decision, auto), /Live NinjaOne/);
  assert.equal(reftabWrites, 0);
  live.lastLoggedOnUser = { userName: syncedOwner };
  await service.startHardwareDecommission(decision, auto);
  assert.equal(record().categoryId, "19");
  assert.equal(loanSubmitted, true);
  assert.equal(confirmedLoan, true);
  assert.deepEqual(createdAsset?.status, { name: "Decommissioned" });
  assert.match(String(createdAsset?.notes), /Last known NinjaOne user: 7HILLS\\Owner/);
  assert.doesNotMatch(String(createdAsset?.notes), /over 1 year|COVID/);
  await assert.rejects(service.confirmHardwareDecommission({ id: id(), choice: "remove", confirmedInReftab: true }, actor), /over 1 year offline/);
  assert.equal(ninjaWrites, 0);
});

test("a former borrower's laptop stays held if the status change closes its loan, including during recovery", async () => {
  syncedOwner = "7HILLS\\Owner";
  directoryUsers = [{ ...directoryOwner, isActive: false }];
  live.displayName = device.displayName;
  closesLoanOnDecommission = true;
  const auto = { ...actor, actorEmployeeId: "system:offline-device-decommission", jobId: "queued" };
  await assert.rejects(service.startHardwareDecommission({
    ...input, categoryId: "Laptop", expectedRecipientEmail: directoryOwner.email,
  }, auto), /not confirmed exactly one active loan/);
  assert.equal(record().status, "REVIEW_REQUIRED");
  assert.deepEqual(createdAsset?.status, { name: "Decommissioned" });
  await assert.rejects(service.verifyHardwareDecommission(id(), actor), /not confirmed exactly one active loan/);
  assert.equal(record().status, "REVIEW_REQUIRED");
  confirmedLoan = true;
  await service.verifyHardwareDecommission(id(), actor);
  assert.equal(record().status, "AWAITING_CONFIRMATION");
  assert.equal(reftabWrites, 1);
  assert.equal(ninjaWrites, 0);
});

test("automatic decommission stops before creation when the live device or synced owner changes", async () => {
  const auto = { ...actor, actorEmployeeId: "system:offline-device-decommission" };
  syncedOwner = "7HILLS\\former";
  for (const changed of [{ systemName: "PC-1" }, { systemName: device.systemName, offline: false },
    { systemName: device.systemName, offline: true, ownerEmail: "different@example.org" }]) {
    Object.assign(live, changed);
    await assert.rejects(service.startHardwareDecommission({ ...input, categoryId: "Laptop" }, auto), /Live NinjaOne/);
  }
  syncedOwner = null;
  await assert.rejects(service.startHardwareDecommission({ ...input, categoryId: "Laptop" }, auto), /no longer matches/);
  assert.equal(reftabWrites, 0);
});

test("owner-independent creation persists notes and waits for visual confirmation", async () => {
  const result = await service.startHardwareDecommission(input, actor);
  assert.equal(result.status, "AWAITING_CONFIRMATION");
  assert.equal(record().actorEmployeeId, actor.actorEmployeeId);
  assert.equal(createdAsset?.notes, record().assetNotes);
  assert.match(String(record().assetNotes), /IT Reviewer \(IT123; it@example.test\)/);
  assert.match(String(record().assetNotes), /This device has been offline for at least 6 months/);
  assert.equal(audits[0].status, "SUCCEEDED");
  assert.equal(ninjaWrites, 0);
  assert.equal(localDeletes, 0);
  await service.startHardwareDecommission(input, actor);
  assert.equal(reftabWrites, 1, "duplicate requests resume the saved review");
});

test("concurrent creates reserve the same device only once", async () => {
  const results = await Promise.allSettled([service.startHardwareDecommission(input, actor), service.startHardwareDecommission(input, actor)]);
  assert.ok(results.some((result) => result.status === "fulfilled"));
  assert.equal(reftabWrites, 1);
});

test("stale cache cannot allow a recently active device to be decommissioned", async () => {
  live.lastContact = Date.now() / 1000;
  await assert.rejects(service.startHardwareDecommission(input, actor), /within the last 6 months/);
  assert.equal(saved, null);
  assert.equal(reftabWrites, 0);
});

test("no external action occurs if the audit insert fails", async () => {
  failAuditStart = true;
  await assert.rejects(service.startHardwareDecommission(input, actor), /audit unavailable/);
  assert.equal(record().status, "FAILED");
  assert.equal(reftabWrites, 0);
});

test("known creation rejection can be retried without losing the saved actor", async () => {
  reftabOutcome = "rejected";
  await assert.rejects(service.startHardwareDecommission(input, actor), /Validation failed/);
  assert.equal(record().status, "FAILED");
  reftabOutcome = "success";
  await service.startHardwareDecommission(input, actor);
  assert.equal(record().status, "AWAITING_CONFIRMATION");
});

test("failed decommissions stay reserved in review and counts but the saved action can retry", async () => {
  const { getOwnerReconciliationResult, getMissingReftabAssetRow } = await import("./owner-reconciliation");
  const before = await getOwnerReconciliationResult();
  assert.equal(before.missingReftabRows.length, 1);
  assert.equal(before.summary.missingReftabCount, 1);

  reftabOutcome = "rejected";
  await assert.rejects(service.startHardwareDecommission(input, actor), /Validation failed/);
  const workflowId = id();
  const after = await getOwnerReconciliationResult();
  assert.equal(after.missingReftabRows.length, 0);
  assert.equal(after.summary.missingReftabCount, 0);
  assert.equal(await getMissingReftabAssetRow(input.ninjaDeviceId), null);
  assert.equal((await getMissingReftabAssetRow(input.ninjaDeviceId, { retryFailedDecommission: true }))?.assetTag, input.assetTag);

  reftabOutcome = "success";
  const retried = await service.startHardwareDecommission(input, actor);
  assert.equal(retried.id, workflowId);
  assert.equal(retried.status, "AWAITING_CONFIRMATION");
  assert.equal((await getOwnerReconciliationResult()).summary.missingReftabCount, 0);
  assert.equal(await getMissingReftabAssetRow(input.ninjaDeviceId, { retryFailedDecommission: true }), null,
    "a successful or uncertain creation must never be made available for another import");
});

test("a failed status lookup can be diagnosed and the saved decommission retried", async (t) => {
  const { getDecommissionedReftabStatusId } = await import("./ref-tab");
  labels = [{ statid: 1, name: "Available" }];
  await assert.rejects(service.startHardwareDecommission(input, actor), /No accessible Reftab status label.*No asset was created/);
  const workflowId = id();
  assert.equal(record().status, "FAILED");
  assert.equal(reftabWrites, 0);

  // Reproduce a saved failure from a version that could not distinguish missing and duplicate labels.
  const savedError = 'Reftab must have exactly one accessible status label named "Decommissioned". (Audit audit-0)';
  record().error = savedError;
  const fetch = t.mock.method(globalThis, "fetch", globalThis.fetch);
  await assert.rejects(service.verifyHardwareDecommission(workflowId, actor), /exactly one.*audit-0.*Actions & Audit/);
  assert.equal(fetch.mock.callCount(), 0);

  await assert.rejects(getDecommissionedReftabStatusId(), /No accessible Reftab status label/);
  labels.push({ statid: 9, name: "Decommissioned" });
  assert.equal(await getDecommissionedReftabStatusId(), 9);
  assert.deepEqual(fetch.mock.calls.map(({ arguments: [url, init] }) => [new URL(String(url)).pathname, init?.method]),
    [["/api/status", "GET"], ["/api/status", "GET"]]);
  assert.equal(record().error, savedError);
  assert.equal(audits[0].status, "FAILED");

  const retried = await service.startHardwareDecommission(input, actor);
  assert.equal(retried.id, workflowId);
  assert.equal(retried.status, "AWAITING_CONFIRMATION");
  assert.deepEqual(audits.map((a) => a.status), ["FAILED", "SUCCEEDED"]);
  assert.equal(reftabWrites, 1);
  assert.equal(ninjaWrites, 0);
});

for (const outcome of ["timeout", "bad notes", "local save failure"] as const) {
  test(`a ${outcome} during Reftab creation requires review and does not recreate the asset`, async () => {
    if (outcome === "local save failure") failLocalSave = true;
    else reftabOutcome = outcome;
    await assert.rejects(service.startHardwareDecommission(input, actor));
    assert.equal(record().status, "REVIEW_REQUIRED");
    assert.equal(audits[0].status, "REVIEW_REQUIRED");
    await service.startHardwareDecommission(input, actor);
    assert.equal(reftabWrites, 1);
    failLocalSave = false;
    if (outcome === "bad notes") {
      await assert.rejects(service.verifyHardwareDecommission(id(), actor), /complete app-generated Asset Notes/);
      createdAsset!.notes = record().assetNotes;
    }
    await service.verifyHardwareDecommission(id(), actor);
    assert.equal(record().status, "AWAITING_CONFIRMATION");
    assert.equal(ninjaWrites, 0);
  });
}

test("visual confirmation and verified Reftab notes are both mandatory before removal", async () => {
  await service.startHardwareDecommission(input, actor);
  await assert.rejects(service.confirmHardwareDecommission({ id: id(), choice: "remove", confirmedInReftab: false }, actor), /Visually confirm/);
  createdAsset!.notes = "modified";
  await assert.rejects(service.confirmHardwareDecommission({ id: id(), choice: "remove", confirmedInReftab: true }, actor), /complete app-generated Asset Notes/);
  assert.equal(ninjaWrites, 0);
});

test("keep confirms the actor without touching NinjaOne and can be reopened for later removal", async () => {
  await service.startHardwareDecommission(input, actor);
  await service.confirmHardwareDecommission({ id: id(), choice: "keep", confirmedInReftab: true }, actor);
  assert.equal(record().status, "KEPT");
  assert.equal(record().confirmedByEmployeeId, actor.actorEmployeeId);
  assert.equal(ninjaWrites, 0);
  await service.confirmHardwareDecommission({ id: id(), choice: "remove", confirmedInReftab: true }, actor);
  assert.equal(record().status, "NINJA_DECOMMISSIONED");
  assert.equal(ninjaWrites, 1);
  assert.equal(localDeletes, 1);
});

for (const change of ["recent activity", "online", "different uid", "missing uid"] as const) {
  test(`${change} discovered at confirmation prevents NinjaOne removal`, async () => {
    await service.startHardwareDecommission(input, actor);
    if (change === "recent activity") live.lastContact = Date.now() / 1000;
    if (change === "online") live.offline = false;
    if (change === "different uid") live.uid = "replacement";
    if (change === "missing uid") live.uid = null;
    await assert.rejects(service.confirmHardwareDecommission({ id: id(), choice: "remove", confirmedInReftab: true }, actor));
    assert.equal(record().status, "AWAITING_CONFIRMATION");
    assert.equal(ninjaWrites, 0);
    assert.equal(localDeletes, 0);
  });
}

test("simultaneous removal confirmations produce one audited NinjaOne POST", async () => {
  await service.startHardwareDecommission(input, actor);
  const confirmation = { id: id(), choice: "remove" as const, confirmedInReftab: true };
  await Promise.allSettled([service.confirmHardwareDecommission(confirmation, actor), service.confirmHardwareDecommission(confirmation, actor)]);
  assert.equal(ninjaWrites, 1);
  assert.equal(record().status, "NINJA_DECOMMISSIONED");
});

for (const outcome of ["rejected", "timeout", "server error"] as const) {
  test(`NinjaOne ${outcome} preserves the correct review state`, async () => {
    await service.startHardwareDecommission(input, actor);
    ninjaOutcome = outcome;
    const confirmation = { id: id(), choice: "remove" as const, confirmedInReftab: true };
    await assert.rejects(service.confirmHardwareDecommission(confirmation, actor));
    assert.equal(localDeletes, 0);
    assert.equal(record().status, outcome === "rejected" ? "AWAITING_CONFIRMATION" : "REMOVE_REVIEW_REQUIRED");
    if (outcome !== "rejected") {
      await assert.rejects(service.confirmHardwareDecommission(confirmation, actor), /not ready/);
      await assert.rejects(service.verifyHardwareDecommission(id(), actor), /has not confirmed/);
      live.approvalStatus = "DECOMMISSIONED";
      await service.verifyHardwareDecommission(id(), actor);
      assert.equal(record().status, "NINJA_DECOMMISSIONED");
      assert.equal(localDeletes, 1);
      assert.equal(ninjaWrites, 1, "status recovery must never repeat a removal");
    }
  });
}
