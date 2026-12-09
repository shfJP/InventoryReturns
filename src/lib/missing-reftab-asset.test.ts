import assert from "node:assert/strict";
import { after, before, beforeEach, test, type TestContext } from "node:test";

type RecordData = Record<string, unknown>;
let service: typeof import("./missing-reftab-asset");
let reconciliation: typeof import("./owner-reconciliation");
let automation: typeof import("./house-reconciliation");
const globals = globalThis as unknown as { prisma?: unknown };
const originalPrisma = globals.prisma;
const owner = { employeeId: "IT123", displayName: "IT Help", email: "ithelp@sevenhills.org", upn: null, isActive: true };
const actor = { actorEmployeeId: "REVIEWER", actorName: "Reviewer", actorEmail: "reviewer@example.test" };
const input = { assetTag: "HOUSE01", ninjaDeviceId: "123", categoryId: "456" };
let login: string | null;
let lastLogin: string | undefined;
let directoryOwner: typeof owner | null;
let assignments: RecordData[];
let unresolved: RecordData[];
let audits: RecordData[];
let writes: { path: string; body: RecordData }[];
let existingLiveAsset: boolean;
let existingStatus: string;
let liveLoans: unknown;
let checkoutFails: boolean;
let auditFails: boolean;
let cacheInvalidations: number;
let computerName: string;
let categories: { cid: number; name: string }[];
let jobs: Record<string, any>[];
let processNext: typeof import("./reconciliation-jobs").processNextReconciliationJob;

before(async () => {
  const models = {
    ninjaOneDevice: { findMany: async () => [{
      id: "123", systemName: computerName, displayName: null, dnsName: null, netbiosName: null,
      nodeClass: "WINDOWS_WORKSTATION", likelyUser: login,
      detailsJson: JSON.stringify({ serialNumber: "HOUSE01", model: "OptiPlex", lastLoggedOnUser: { userName: lastLogin } }),
      loginObservations: [],
    }] },
    user: {
      findMany: async () => directoryOwner ? [directoryOwner] : [],
      findFirst: async ({ where }: { where: RecordData }) => {
        assert.deepEqual(where, {
          isActive: true, OR: [
            { email: { equals: "ithelp@sevenhills.org", mode: "insensitive" } },
            { upn: { equals: "ithelp@sevenhills.org", mode: "insensitive" } },
          ],
        });
        return directoryOwner;
      },
    },
    hardwareDecommission: { findMany: async () => [] },
    reconciliationJob: {
      findMany: async ({ where }: { where: { action: { in: string[] }; status: string } }) =>
        jobs.filter(job => where.action.in.includes(job.action) && job.status === where.status),
      findFirst: async () => jobs.find((job) => ["QUEUED", "RUNNING", "FAILED", "REVIEW_REQUIRED", "BLOCKED"].includes(job.status)) ?? null,
      create: async ({ data }: { data: RecordData }) => {
        const job = { id: String(jobs.length), status: "QUEUED", attempts: 0, categoryId: null, ...data, updatedAt: new Date() };
        jobs.push(job);
        return job;
      },
      updateMany: async ({ where, data }: { where: RecordData; data: Record<string, any> }) => {
        if (!where.id) return { count: 0 };
        const job = jobs.find((job) => job.id === where.id && (!where.status || job.status === where.status));
        if (!job) return { count: 0 };
        const attempts = data.attempts?.increment ? job.attempts + data.attempts.increment : job.attempts;
        Object.assign(job, data, { attempts, updatedAt: new Date() });
        return { count: 1 };
      },
    },
    equipmentAssignment: {
      findMany: async () => assignments,
      findFirst: async () => assignments[0] ?? null,
      upsert: async ({ create }: { create: RecordData }) => {
        const assignment = { ...create, user: directoryOwner };
        assignments.push(assignment);
        return assignment;
      },
    },
    unresolvedCollection: {
      findMany: async () => unresolved,
      upsert: async ({ create }: { create: RecordData }) => { unresolved.push(create); return create; },
    },
    reconciliationAudit: {
      findFirst: async () => audits.find(audit => ["PENDING", "REVIEW_REQUIRED"].includes(String(audit.status))) ?? null,
      create: async ({ data }: { data: RecordData }) => {
        if (auditFails) throw new Error("Audit unavailable");
        const entry = { ...data, id: `audit-${audits.length}` };
        audits.push(entry);
        return entry;
      },
      update: async ({ where, data }: { where: { id: string }; data: RecordData }) => {
        const entry = audits.find((item) => item.id === where.id)!;
        Object.assign(entry, data);
        return entry;
      },
    },
    appSetting: { findUnique: async () => null, upsert: async ({ where }: { where: { key: string } }) => { if (where.key.endsWith(":invalidated")) cacheInvalidations++; return { count: 1 }; } },
    $queryRaw: async () => [{ acquired: true }],
  };
  globals.prisma = { ...models, $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback(models) };
  Object.assign(process.env, {
    REF_TAB_API_URL: "https://reftab.house.test/api",
    REF_TAB_API_PUBLIC_KEY: "test", REF_TAB_API_SECRET_KEY: "test",
    REF_TAB_CREATE_MISSING_LOANEES: "false", REF_TAB_CREATE_ASSET_ENDPOINT: "assets",
    REF_TAB_CHECKOUT_ENDPOINT: "loans", REF_TAB_CREATE_ASSET_LOCATION_ID: "67497",
  });
  service = await import("./missing-reftab-asset");
  reconciliation = await import("./owner-reconciliation");
  automation = await import("./house-reconciliation");
  processNext = (await import("./reconciliation-jobs")).processNextReconciliationJob;
});

after(() => { if (originalPrisma === undefined) delete globals.prisma; else globals.prisma = originalPrisma; });
beforeEach(() => {
  login = "7HILLS\\house";
  lastLogin = undefined;
  directoryOwner = null;
  assignments = [];
  unresolved = [];
  audits = [];
  jobs = [];
  writes = [];
  existingLiveAsset = checkoutFails = auditFails = false;
  existingStatus = "Available";
  liveLoans = [];
  cacheInvalidations = 0;
  computerName = "HOUSE-DT01";
  categories = [{ cid: 789, name: "Laptops" }, { cid: 456, name: "OptiPlex Desktops" }];
});

function mockReftab(t: TestContext, expectedLoaneeId = 123, categoryTimeouts = 0) {
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "error", () => {});
  t.mock.method(globalThis, "fetch", async (value: string, init?: RequestInit) => {
    const url = new URL(value);
    assert.equal(url.origin, "https://reftab.house.test");
    if (init?.method === "GET" && url.pathname === "/api/assets/HOUSE01") {
      const created = writes.find(write => write.path === "/api/assets");
      if (created) return Response.json({ ...created.body, statusName: existingStatus });
      return existingLiveAsset ? Response.json({ aid: "HOUSE01", statusName: existingStatus }) : new Response(null, { status: 404 });
    }
    if (init?.method === "GET" && url.pathname === "/api/loans") {
      assert.equal(url.searchParams.get("aid"), "HOUSE01");
      return Response.json(liveLoans);
    }
    if (init?.method === "PUT" && url.pathname === "/api/loans/789") {
      const body = JSON.parse(String(init.body));
      assert.equal(body.status, "in");
      writes.push({ path: url.pathname, body });
      return Response.json({});
    }
    if (init?.method === "GET" && url.pathname === "/api/loanees") {
      return Response.json([
        { lnid: 999, employeeId: "IT123", email: "wrong@example.test" },
        { lnid: 123, email: "ITHELP@sevenhills.org" },
        { lnid: 456, employeeId: "EMP456", email: "employee@sevenhills.org" },
      ]);
    }
    if (init?.method === "GET" && url.pathname === "/api/categories") {
      if (categoryTimeouts-- > 0) throw new Error("Reftab categories offset 0 timed out after 30s");
      return Response.json(categories);
    }
    assert.equal(init?.method, "POST");
    const body = JSON.parse(String(init?.body)) as RecordData;
    writes.push({ path: url.pathname, body });
    if (url.pathname === "/api/assets") return Response.json({ aid: "HOUSE01" });
    assert.equal(url.pathname, "/api/loans");
    assert.equal(body.lnid, expectedLoaneeId, "loans must use the intended Reftab loanee");
    assert.deepEqual(body.aids, ["HOUSE01"]);
    return checkoutFails
      ? Response.json({ error: "Checkout rejected" }, { status: 400 })
      : Response.json({ lid: 789 });
  });
}

test("automatically imports a missing House device and does not repeat it", async (t) => {
  mockReftab(t);
  assert.deepEqual(await automation.reconcileHouseDevices(), { completed: 0, queued: 1, skipped: 0, failed: 0 });
  assert.equal(writes.length, 0);
  assert.equal(jobs[0].recipientEmail, owner.email);
  await processNext();
  assert.equal(jobs[0].status, "SUCCEEDED");
  assert.deepEqual(writes.map((item) => item.path), ["/api/assets", "/api/loans"]);
  assert.equal(unresolved[0].employeeEmail, owner.email);
  assert.equal(audits[0].actorEmployeeId, "system:house-reconciliation");
  assert.deepEqual(await automation.reconcileHouseDevices(), { completed: 0, queued: 0, skipped: 0, failed: 0 });
  assert.equal(writes.length, 2);
  assert.equal(writes[0].body.cid, 456);
});

test("House imports use Desktop even with a laptop hostname and a different selected category", async (t) => {
  mockReftab(t);
  computerName = "HOUSE-LT";
  await service.addMissingReftabAsset({ ...input, categoryId: "789" }, actor);
  assert.equal(writes[0].body.cid, 456);
  assert.match(String(audits[0].notes), /Category policy: Desktop/);
});

test("House import retries a timed out Desktop lookup before creating the asset once", async (t) => {
  mockReftab(t, 123, 1);
  await service.addMissingReftabAsset(input, actor);
  assert.deepEqual(writes.map(item => item.path), ["/api/assets", "/api/loans"]);
  assert.equal(writes[0].body.cid, 456);
});

test("two Desktop lookup timeouts preserve the saved job for retry", async (t) => {
  mockReftab(t, 123, 2);
  await automation.reconcileHouseDevices();
  await processNext();
  assert.equal(jobs[0].status, "FAILED");
  assert.ok(jobs[0].nextAttemptAt);
  assert.match(jobs[0].error, /REF_TAB_CREATE_ASSET_DESKTOP_CATEGORY_ID/);
  assert.deepEqual(writes, []);
});

test("House imports fail before writing when a Desktop category cannot be identified", async (t) => {
  mockReftab(t);
  categories = [{ cid: 789, name: "Laptops" }];
  await assert.rejects(service.addMissingReftabAsset(input, actor), /House computers require a Desktop category/);
  assert.equal(writes.length, 0);
  assert.equal(audits[0].status, "FAILED");
});

test("automatic imports recheck the House login before writing", async (t) => {
  mockReftab(t);
  login = "7HILLS\\employee";
  directoryOwner = { ...owner, employeeId: "EMP456", displayName: "Employee", email: "employee@sevenhills.org" };
  await assert.rejects(service.addMissingReftabAsset({ ...input, requireHouse: true }, actor), /no longer has the House login/);
  assert.equal(writes.length, 0);
});

for (const withDirectoryOwner of [false, true]) {
  test(`creates and loans a house device ${withDirectoryOwner ? "with" : "without"} a directory account`, async (t) => {
    mockReftab(t);
    if (withDirectoryOwner) directoryOwner = owner;
    const result = await service.addMissingReftabAsset(input, actor);
    assert.equal(result.recipient.email, "ithelp@sevenhills.org");
    assert.deepEqual(result.result, { aid: "HOUSE01", loaneeId: "123", outcome: "created-and-assigned" });
    assert.deepEqual(writes.map((item) => item.path), ["/api/assets", "/api/loans"]);
    assert.match(String(writes[0].body.notes), /7HILLS\\house.*Requested Reftab borrower: ithelp@sevenhills.org/);
    assert.equal(writes[0].body.aid, "HOUSE01");
    assert.equal(writes[0].body.id, undefined);
    assert.equal(writes[0].body.serial, "HOUSE01");
    assert.equal(writes[0].body.title, "HOUSE-DT01");
    assert.equal(writes[0].body.cid, 456);
    assert.equal(audits[0].status, "SUCCEEDED");
    assert.equal(audits[0].actorEmployeeId, actor.actorEmployeeId);
    assert.match(String(audits[0].evidenceJson), /ithelp@sevenhills.org/);
    assert.equal(cacheInvalidations, 1);
    if (withDirectoryOwner) {
      assert.equal(assignments[0].assignedToEmployeeId, "IT123");
      assert.equal(unresolved.length, 0);
    } else {
      assert.equal(assignments.length, 0);
      assert.equal(unresolved[0].employeeEmail, "ithelp@sevenhills.org");
      assert.equal(unresolved[0].source, "reftab_unmatched_assignee");
    }
    assert.equal((await reconciliation.getOwnerReconciliationResult()).missingReftabRows.length, 0);
    await assert.rejects(service.addMissingReftabAsset(input, actor), /No current NinjaOne device/);
    assert.equal(writes.length, 2, "a repeat import must not write again");
  });
}

test("keeps ordinary missing-device imports assigned to their active directory owner", async (t) => {
  mockReftab(t, 456);
  login = "7HILLS\\employee";
  directoryOwner = {
    employeeId: "EMP456", displayName: "Employee", email: "employee@sevenhills.org",
    upn: null, isActive: true,
  };
  const result = await service.addMissingReftabAsset(input, actor);
  assert.equal(result.recipient.email, "employee@sevenhills.org");
  assert.equal(assignments[0].assignedToEmployeeId, "EMP456");
  assert.equal(unresolved.length, 0);
  assert.equal(audits[0].status, "SUCCEEDED");
  assert.equal((await reconciliation.getOwnerReconciliationResult()).missingReftabRows.length, 0);
});

test("rechecks the current login and ignores supplied owner/identity overrides", async (t) => {
  mockReftab(t);
  const untrustedInput = { ...input, ownerEmployeeId: "IT123", ownerEmail: "other@example.test", serial: "WRONG" };
  await service.addMissingReftabAsset(untrustedInput, actor);
  assert.equal(writes[0].body.serial, "HOUSE01");
  assert.equal(writes[1].body.lnid, 123);
});

for (const otherLogin of [null, "MACHINE\\house", "OTHER\\house", "7HILLS\\house2", "7HILLS\\someone"]) {
  test(`does not route unrelated or missing logins to IT Help (${otherLogin})`, async (t) => {
    mockReftab(t);
    login = otherLogin;
    await assert.rejects(service.addMissingReftabAsset(input, actor), /active directory owner/);
    assert.equal(writes.length, 0);
    assert.equal(audits.length, 0);
  });
}

test("rejects a stale asset identity without contacting Reftab", async (t) => {
  mockReftab(t);
  await assert.rejects(service.addMissingReftabAsset({ ...input, assetTag: "STALE" }, actor), /No current NinjaOne device/);
  assert.equal(writes.length, 0);
});

const loan = { lid: 789, lnid: 123, aids: ["HOUSE01"], status: "out" };
for (const [outcome, loans, paths] of [
  ["already-assigned", [loan], []],
  ["already-assigned", [{ ...loan, lnid: undefined, loaneeEmail: owner.email }], []],
  ["checked-out", [], ["/api/loans"]],
  ["transferred", [{ ...loan, lnid: 999 }], ["/api/loans/789", "/api/loans"]],
] as const) {
  test(`saved House import reconciles an existing asset: ${outcome} (${JSON.stringify(loans)})`, async (t) => {
    mockReftab(t);
    await automation.reconcileHouseDevices();
    Object.assign(jobs[0], { status: "FAILED", attempts: 1 });
    existingLiveAsset = true;
    categories = [];
    liveLoans = loans;
    await processNext();
    assert.equal(jobs[0].status, "SUCCEEDED", jobs[0].error);
    assert.deepEqual(writes.map(w => w.path), paths);
    assert.equal(JSON.parse(String(audits.at(-1)?.resultJson)).outcome, outcome);
    assert.equal(unresolved[0].employeeEmail, owner.email);
  });
}

for (const [reason, loans] of [
  ["malformed response", {}], ["unidentified borrower", [{ ...loan, lnid: null }]],
  ["ambiguous loans", [loan, { ...loan, lid: 790 }]], ["wrong asset", [{ ...loan, aids: ["OTHER"] }]],
  ["shared loan", [{ ...loan, lnid: 999, aids: ["HOUSE01", "OTHER"] }]], ["decommissioned asset", []],
] as const) {
  test(`existing House assignment stops before writes for ${reason}`, async (t) => {
    mockReftab(t);
    existingLiveAsset = true;
    liveLoans = loans;
    if (reason === "decommissioned asset") existingStatus = "Decommissioned";
    await assert.rejects(service.addMissingReftabAsset(input, actor));
    assert.deepEqual(writes, []);
    assert.equal(audits[0].status, "FAILED");
  });
}

test("a failed checkout requires review and does not claim a completed local assignment", async (t) => {
  mockReftab(t);
  checkoutFails = true;
  await assert.rejects(service.addMissingReftabAsset(input, actor), /created, but checkout failed.*Check Reftab/);
  assert.equal(audits[0].status, "REVIEW_REQUIRED");
  assert.equal(assignments.length, 0);
  assert.equal(unresolved.length, 0);
  assert.equal(cacheInvalidations, 1);
});

test("does not write to Reftab when the audit cannot be saved", async (t) => {
  mockReftab(t);
  auditFails = true;
  await assert.rejects(service.addMissingReftabAsset(input, actor), /Audit unavailable/);
  assert.equal(writes.length, 0);
});

async function queueSharedPc() {
  login = "unresolved";
  lastLogin = "STETSONSTINGERS\\AKeane";
  computerName = "LABCOMPUTER4";
  const { enqueueReconciliation } = await import("./reconciliation-jobs");
  return enqueueReconciliation({ ...input, action: "import-shared-pc" }, actor);
}

test("Shared PC queues an unassigned asset, records the NinjaOne login and clears the missing count", async (t) => {
  mockReftab(t);
  const job = await queueSharedPc();
  existingStatus = "Unassigned";
  assert.equal(job.recipientEmail, null);
  assert.equal(writes.length, 0);
  await processNext();
  assert.equal(jobs[0].status, "SUCCEEDED", jobs[0].error);
  assert.deepEqual(writes.map(write => write.path), ["/api/assets"]);
  assert.match(String(writes[0].body.notes), /Shared or Non-User computer\nLast known NinjaOne user: STETSONSTINGERS\\AKeane/);
  assert.equal(audits.at(-1)?.jobId, job.id);
  assert.equal(audits.at(-1)?.actorEmployeeId, actor.actorEmployeeId);
  assert.deepEqual(assignments, []);
  assert.deepEqual(unresolved, []);
  assert.equal((await reconciliation.getOwnerReconciliationResult()).summary.missingReftabCount, 0);
});

test("Shared PC holds an existing asset for review without changing it", async (t) => {
  mockReftab(t);
  await queueSharedPc();
  existingLiveAsset = true;
  await processNext();
  assert.equal(jobs[0].status, "BLOCKED", jobs[0].error);
  assert.deepEqual(writes, []);
});

async function queueInactiveOwnerImport() {
  login = "7HILLS\\employee";
  directoryOwner = { ...owner, employeeId: "EMP456", displayName: "Employee", email: "employee@sevenhills.org", isActive: false };
  const { enqueueReconciliation } = await import("./reconciliation-jobs");
  return enqueueReconciliation({ ...input, action: "import-unassigned" }, actor);
}

test("Import Unassigned queues an inactive owner's device and verifies the Reftab asset without a checkout", async (t) => {
  mockReftab(t);
  existingStatus = "Unassigned";
  const job = await queueInactiveOwnerImport();
  assert.equal(job.recipientEmail, null);
  assert.equal(writes.length, 0);
  await processNext();
  assert.equal(jobs[0].status, "SUCCEEDED", jobs[0].error);
  assert.deepEqual(writes.map(write => write.path), ["/api/assets"]);
  assert.equal(String(writes[0].body.notes).split("\n")[0], "This is an active computer that doesn't have a new assignment.");
  assert.equal(audits.at(-1)?.action, "import-unassigned");
  assert.equal(audits.at(-1)?.jobId, job.id);
  assert.equal(audits.at(-1)?.actorEmployeeId, actor.actorEmployeeId);
  assert.deepEqual(assignments, []);
  assert.equal((await reconciliation.getOwnerReconciliationResult()).summary.missingReftabCount, 0);
});

test("Import Unassigned makes no Reftab writes if the directory owner becomes active before processing", async (t) => {
  mockReftab(t);
  await queueInactiveOwnerImport();
  directoryOwner!.isActive = true;
  await processNext();
  assert.equal(jobs[0].status, "BLOCKED", jobs[0].error);
  assert.deepEqual(writes, []);
});

for (const action of ["import-shared-pc", "add-missing-asset"] as const) {
  test(`a training room PC with a matched directory owner honors ${action}`, async (t) => {
    mockReftab(t, 456);
    computerName = "TRAINING-ROOM-A";
    login = lastLogin = "7HILLS\\employee";
    directoryOwner = { ...owner, employeeId: "EMP456", displayName: "Employee", email: "employee@sevenhills.org" };
    const shared = action === "import-shared-pc";
    if (shared) existingStatus = "Unassigned";
    const { enqueueReconciliation } = await import("./reconciliation-jobs");
    const job = await enqueueReconciliation({ ...input, action }, actor);
    assert.equal(job.recipientEmail, shared ? null : directoryOwner.email);
    await assert.rejects(enqueueReconciliation({
      ...input, action: shared ? "add-missing-asset" : "import-shared-pc",
    }, actor), /already has a saved action/);
    assert.equal(writes.length, 0);
    await processNext();
    assert.equal(jobs[0].status, "SUCCEEDED", jobs[0].error);
    assert.deepEqual(writes.map(write => write.path), shared ? ["/api/assets"] : ["/api/assets", "/api/loans"]);
    if (shared) assert.match(String(writes[0].body.notes), /Last known NinjaOne user: 7HILLS\\employee/);
    assert.equal((await reconciliation.getOwnerReconciliationResult()).summary.missingReftabCount, 0);
  });
}

test("Shared PC rechecks the owner policy before import", async (t) => {
  mockReftab(t);
  await queueSharedPc();
  lastLogin = "7HILLS\\House";
  await processNext();
  assert.equal(jobs[0].status, "BLOCKED", jobs[0].error);
  assert.deepEqual(writes, []);
});

test("Shared PC holds the job when the created asset has an active loan", async (t) => {
  mockReftab(t);
  await queueSharedPc();
  liveLoans = [loan];
  await processNext();
  assert.equal(jobs[0].status, "REVIEW_REQUIRED", jobs[0].error);
  assert.deepEqual(writes.map(write => write.path), ["/api/assets"]);
});
