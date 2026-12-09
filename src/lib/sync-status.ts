import { prisma } from "./db";
import { invalidateUnresolvedCollectionsCache } from "./unresolved-cache";
import { invalidateOwnerReconciliationCache } from "./owner-reconciliation-cache";
import { markReviewChanged } from "./ownership-review";

export type SyncSource = "entra" | "reftab" | "ninjaone";
export type SyncRunState = "idle" | "running" | "success" | "error";

export type SyncRunStatus = {
  source: SyncSource;
  state: SyncRunState;
  lastStartedAt: string | null;
  lastFinishedAt: string | null;
  lastError: string | null;
  lastResult: unknown | null;
};

const SYNC_STATUS_PREFIX = "syncStatus:";
const SYNC_DAEMON_KEY = "syncDaemon";
const STALE_RUNNING_SYNC_MS = 2 * 60 * 60 * 1000;

export type SyncDaemonStatus = {
  startedAt: string | null;
  lastHeartbeatAt: string | null;
  pid: number | null;
};

function statusKey(source: SyncSource): string {
  return `${SYNC_STATUS_PREFIX}${source}`;
}

function defaultStatus(source: SyncSource): SyncRunStatus {
  return {
    source,
    state: "idle",
    lastStartedAt: null,
    lastFinishedAt: null,
    lastError: null,
    lastResult: null,
  };
}

function parseStatus(source: SyncSource, value: string | null | undefined): SyncRunStatus {
  if (!value) return defaultStatus(source);
  try {
    const parsed = JSON.parse(value) as Partial<SyncRunStatus>;
    const status = {
      ...defaultStatus(source),
      ...parsed,
      source,
    };
    if (isStaleRunningStatus(status)) {
      return {
        ...status,
        state: "error",
        lastFinishedAt: status.lastFinishedAt ?? new Date().toISOString(),
        lastError: "Sync did not finish cleanly and was marked stale.",
      };
    }
    return status;
  } catch {
    return defaultStatus(source);
  }
}

function isStaleRunningStatus(status: SyncRunStatus): boolean {
  if (status.state !== "running" || !status.lastStartedAt) return false;

  const lastStartedAt = new Date(status.lastStartedAt).getTime();
  if (!Number.isFinite(lastStartedAt)) return false;

  return Date.now() - lastStartedAt > STALE_RUNNING_SYNC_MS;
}

async function saveStatus(source: SyncSource, status: SyncRunStatus): Promise<SyncRunStatus> {
  await prisma.appSetting.upsert({
    where: { key: statusKey(source) },
    update: { value: JSON.stringify(status) },
    create: { key: statusKey(source), value: JSON.stringify(status) },
  });
  return status;
}

export async function getSyncRunStatus(source: SyncSource): Promise<SyncRunStatus> {
  const row = await prisma.appSetting.findUnique({ where: { key: statusKey(source) } });
  return parseStatus(source, row?.value);
}

export async function getAllSyncRunStatuses(): Promise<Record<SyncSource, SyncRunStatus>> {
  const rows = await prisma.appSetting.findMany({
    where: { key: { in: [statusKey("entra"), statusKey("reftab"), statusKey("ninjaone")] } },
  });
  const byKey = new Map(rows.map((row) => [row.key, row.value]));
  return {
    entra: parseStatus("entra", byKey.get(statusKey("entra"))),
    reftab: parseStatus("reftab", byKey.get(statusKey("reftab"))),
    ninjaone: parseStatus("ninjaone", byKey.get(statusKey("ninjaone"))),
  };
}

export async function markSyncStarted(source: SyncSource): Promise<SyncRunStatus> {
  const current = await getSyncRunStatus(source);
  return saveStatus(source, {
    ...current,
    state: "running",
    lastStartedAt: new Date().toISOString(),
    lastError: null,
  });
}

export async function markSyncFinished(source: SyncSource, result: unknown): Promise<SyncRunStatus> {
  await invalidateUnresolvedCollectionsCache();
  // Directory membership can move a device into or out of automation just
  // as inventory changes can. Wake open review pages after invalidation.
  await invalidateOwnerReconciliationCache();
  await markReviewChanged(prisma);
  const current = await getSyncRunStatus(source);
  return saveStatus(source, {
    ...current,
    state: "success",
    lastFinishedAt: new Date().toISOString(),
    lastError: null,
    lastResult: result,
  });
}

export async function markSyncFailed(source: SyncSource, error: unknown): Promise<SyncRunStatus> {
  const current = await getSyncRunStatus(source);
  return saveStatus(source, {
    ...current,
    state: "error",
    lastFinishedAt: new Date().toISOString(),
    lastError: error instanceof Error ? error.message : String(error),
  });
}

export async function markSyncDaemonHeartbeat(startedAt: string): Promise<SyncDaemonStatus> {
  const status: SyncDaemonStatus = {
    startedAt,
    lastHeartbeatAt: new Date().toISOString(),
    pid: process.pid,
  };
  await prisma.appSetting.upsert({
    where: { key: SYNC_DAEMON_KEY },
    update: { value: JSON.stringify(status) },
    create: { key: SYNC_DAEMON_KEY, value: JSON.stringify(status) },
  });
  return status;
}

export async function getSyncDaemonStatus(): Promise<SyncDaemonStatus> {
  const row = await prisma.appSetting.findUnique({ where: { key: SYNC_DAEMON_KEY } });
  if (!row) return { startedAt: null, lastHeartbeatAt: null, pid: null };
  try {
    const parsed = JSON.parse(row.value) as Partial<SyncDaemonStatus>;
    return {
      startedAt: parsed.startedAt ?? null,
      lastHeartbeatAt: parsed.lastHeartbeatAt ?? null,
      pid: parsed.pid ?? null,
    };
  } catch {
    return { startedAt: null, lastHeartbeatAt: null, pid: null };
  }
}
