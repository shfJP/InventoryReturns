import { prisma } from "./db";
import { fetchWithTimeout } from "./fetch-timeout";
import { loginFromSnapshot } from "./ninja-login-evidence";

const NINJAONE_BASE_URL = (process.env.NINJAONE_BASE_URL ?? "https://app.ninjarmm.com").replace(/\/$/, "");
const NINJAONE_CLIENT_ID = (process.env.NINJAONE_CLIENT_ID ?? "").trim();
const NINJAONE_CLIENT_SECRET = (process.env.NINJAONE_CLIENT_SECRET ?? "").trim();
const NINJAONE_SCOPE = (process.env.NINJAONE_SCOPE ?? "monitoring").trim();
const NINJAONE_PAGE_SIZE = Math.min(Math.max(Number(process.env.NINJAONE_PAGE_SIZE) || 500, 1), 1000);
const NINJAONE_TIMEOUT_MS = Math.max(Number(process.env.NINJAONE_REQUEST_TIMEOUT_MS) || 30_000, 5_000);
const NINJAONE_ENRICH_DEVICE_DETAILS = (process.env.NINJAONE_ENRICH_DEVICE_DETAILS ?? "true").toLowerCase() !== "false";
const NINJAONE_ENRICH_CONCURRENCY = Math.min(Math.max(Number(process.env.NINJAONE_ENRICH_CONCURRENCY) || 5, 1), 20);

type NinjaOneTokenResponse = {
  access_token?: string;
  token_type?: string;
  expires_in?: number;
};

type NinjaOneDeviceRecord = Record<string, unknown>;

type NormalizedNinjaOneDevice = {
  id: string;
  displayName?: string;
  systemName?: string;
  dnsName?: string;
  netbiosName?: string;
  organizationId?: string;
  locationId?: string;
  nodeClass?: string;
  approvalStatus?: string;
  offline?: boolean;
  lastContact?: string;
  lastUpdate?: string;
  likelyUser?: string;
  loginHistoryCheckedAt?: Date;
  detailsJson: string;
};

export type NinjaOneSyncResult = {
  fetched: number;
  upserted: number;
  removed: number;
};

export function isNinjaOneConfigured(): boolean {
  return Boolean(NINJAONE_CLIENT_ID && NINJAONE_CLIENT_SECRET);
}

export class NinjaOneWriteError extends Error {
  constructor(message: string, public readonly outcome: "rejected" | "uncertain") {
    super(message);
    this.name = "NinjaOneWriteError";
  }
}

export function canDecommissionNinjaOne(): boolean {
  return isNinjaOneConfigured() && NINJAONE_SCOPE.split(/\s+/).includes("management");
}

export async function getNinjaOneDecommissionDevice(id: string, checkOwner = false) {
  const token = await getNinjaOneAccessToken();
  const device = await fetchNinjaOneJson(token, `/api/v2/device/${encodeURIComponent(id)}`, `NinjaOne device ${id}`);
  if (!device || typeof device !== "object" || Array.isArray(device)) {
    throw new Error("Could not verify the current NinjaOne device. Check API permissions and try again.");
  }
  const record = device as Record<string, unknown>;
  if (String(record.id) !== id) throw new Error("NinjaOne returned a different device.");
  if (checkOwner && NINJAONE_ENRICH_DEVICE_DETAILS) {
    // Sync reads these fields from separate endpoints. Use the same evidence
    // when checking an unresolved owner immediately before an automatic import.
    const base = `/api/v2/device/${encodeURIComponent(id)}`;
    record.lastLoggedOnUser ??= await fetchNinjaOneJson(token, `${base}/last-logged-on-user`, `NinjaOne last login ${id}`);
    if (!findLikelyUser(record)) {
      record.customFields ??= await fetchNinjaOneJson(token, `${base}/custom-fields`, `NinjaOne custom fields ${id}`);
    }
  }
  return {
    id, uid: valueToString(record.uid) ?? null,
    displayName: valueToString(record.displayName) ?? null,
    systemName: valueToString(record.systemName) ?? null,
    netbiosName: valueToString(record.netbiosName) ?? null,
    dnsName: valueToString(record.dnsName) ?? null,
    likelyUser: findLikelyUser(record) ?? null,
    lastLogin: firstString(record, ["lastLoggedOnUser.userName", "lastLoggedOnUser.username", "lastLoggedOnUser.email",
      "lastLoggedOnUser.userPrincipalName", "lastLoggedInUser", "lastLoggedInUsername"]) ?? null,
    offline: typeof record.offline === "boolean" ? record.offline : null,
    lastContact: valueToString(record.lastContact) ?? null,
    approvalStatus: valueToString(record.approvalStatus) ?? null,
  };
}

export async function decommissionNinjaOneDevice(id: string): Promise<{ ninjaDeviceId: string; action: string }> {
  // Public API supports decommissioning managed devices, not DELETE /device/{id}.
  if (!NINJAONE_SCOPE.split(/\s+/).includes("management")) {
    throw new NinjaOneWriteError("NinjaOne removal requires NINJAONE_SCOPE to include management and an OAuth client authorized for that scope.", "rejected");
  }
  const token = await getNinjaOneAccessToken();
  const response = await fetchWithTimeout(
    `${NINJAONE_BASE_URL}/api/v2/device/${encodeURIComponent(id)}/decommission`,
    { method: "POST", headers: { Accept: "application/json", Authorization: `Bearer ${token}` }, cache: "no-store" },
    NINJAONE_TIMEOUT_MS, `NinjaOne decommission device ${id}`,
  ).catch((error) => { throw new NinjaOneWriteError(error instanceof Error ? error.message : String(error), "uncertain"); });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new NinjaOneWriteError(`NinjaOne decommission returned ${response.status}: ${text}`,
      response.status >= 500 || response.status === 408 ? "uncertain" : "rejected");
  }
  return { ninjaDeviceId: id, action: "decommission" };
}

function valueToString(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value === "string") return value.trim() || undefined;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["email", "mail", "userPrincipalName", "upn", "displayName", "name", "username", "userName", "id"]) {
      const text = valueToString(record[key]);
      if (text) return text;
    }
  }
  return undefined;
}

function getNested(obj: unknown, path: string): unknown {
  if (obj == null || typeof obj !== "object") return undefined;
  let cur: unknown = obj;
  for (const part of path.split(".")) {
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function firstString(record: NinjaOneDeviceRecord, paths: string[]): string | undefined {
  for (const path of paths) {
    const value = valueToString(getNested(record, path));
    if (value) return value;
  }
  return undefined;
}

function findLikelyUser(record: NinjaOneDeviceRecord): string | undefined {
  const direct = firstString(record, [
    "owner",
    "ownerName",
    "ownerUser",
    "ownerUsername",
    "ownerEmail",
    "assignedTo",
    "assignedUser",
    "assignedUserName",
    "assignedUsername",
    "assignedUserEmail",
    "assignedToUser",
    "assignedToUserName",
    "assignedToEmail",
    "primaryUser",
    "primaryUsername",
    "primaryUserEmail",
    "lastLoggedInUser",
    "lastLoggedInUsername",
    "loggedInUser",
    "loggedInUsername",
    "currentUser",
    "lastUser",
    "user",
    "userName",
    "username",
    "userData.lastLoggedInUser",
    "userData.lastLoggedInUsername",
    "userData.loggedInUser",
    "userData.loggedInUsername",
    "userData.owner",
    "userData.ownerEmail",
    "userData.assignedTo",
    "userData.assignedUser",
    "userData.primaryUser",
    "fields.lastLoggedInUser",
    "fields.lastLoggedInUsername",
    "fields.loggedInUser",
    "fields.loggedInUsername",
    "fields.owner",
    "fields.ownerEmail",
    "fields.assignedTo",
    "fields.assignedUser",
    "fields.primaryUser",
    "references.lastLoggedInUser",
    "references.loggedInUser",
    "references.owner",
    "references.assignedUser",
    "references.primaryUser",
    "lastLoggedOnUser.userName",
    "lastLoggedOnUser.username",
    "lastLoggedOnUser.email",
    "lastLoggedOnUser.userPrincipalName",
    "customFields.owner",
    "customFields.ownerEmail",
    "customFields.assignedTo",
    "customFields.assignedUser",
    "customFields.primaryUser",
  ]);
  if (direct) return direct;

  for (const sectionName of ["userData", "fields", "references", "customFields"]) {
    const section = record[sectionName];
    if (section == null || typeof section !== "object") continue;
    for (const [key, value] of Object.entries(section as Record<string, unknown>)) {
      const normalizedKey = key.toLowerCase();
      if (
        normalizedKey.includes("user") ||
        normalizedKey.includes("login") ||
        normalizedKey.includes("owner") ||
        normalizedKey.includes("assign")
      ) {
        const text = valueToString(value);
        if (text) return text;
      }
    }
  }

  return undefined;
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function getNinjaOneAccessToken(): Promise<string> {
  if (!isNinjaOneConfigured()) {
    throw new Error("NinjaOne is not configured. Set NINJAONE_CLIENT_ID and NINJAONE_CLIENT_SECRET.");
  }

  const body = new URLSearchParams({
    grant_type: "client_credentials",
    client_id: NINJAONE_CLIENT_ID,
    client_secret: NINJAONE_CLIENT_SECRET,
    scope: NINJAONE_SCOPE,
  });
  const res = await fetchWithTimeout(
    `${NINJAONE_BASE_URL}/ws/oauth/token`,
    {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body,
    },
    NINJAONE_TIMEOUT_MS,
    "NinjaOne OAuth token"
  );

  const data = (await res.json().catch(() => ({}))) as NinjaOneTokenResponse & { error?: string; error_description?: string };
  if (!res.ok || !data.access_token) {
    throw new Error(`NinjaOne OAuth token failed: ${res.status} ${JSON.stringify(data)}`);
  }
  return data.access_token;
}

function listFromResponse(data: unknown): NinjaOneDeviceRecord[] {
  if (Array.isArray(data)) return data.filter((item): item is NinjaOneDeviceRecord => item != null && typeof item === "object");
  if (data != null && typeof data === "object") {
    const record = data as Record<string, unknown>;
    for (const key of ["devices", "nodes", "results", "items", "data"]) {
      const list = record[key];
      if (Array.isArray(list)) return list.filter((item): item is NinjaOneDeviceRecord => item != null && typeof item === "object");
    }
  }
  return [];
}

async function fetchNinjaOneJson(token: string, path: string, label: string): Promise<unknown | null> {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const res = await fetchWithTimeout(
    `${NINJAONE_BASE_URL}${normalizedPath}`,
    {
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
      },
    },
    NINJAONE_TIMEOUT_MS,
    label
  );
  if (!res.ok) {
    console.warn(`[ninjaone] ${label} returned ${res.status}: ${await res.text()}`);
    return null;
  }
  return res.json().catch(() => null);
}

async function fetchAllNinjaOneDevices(token: string): Promise<NinjaOneDeviceRecord[]> {
  const out: NinjaOneDeviceRecord[] = [];
  let after: string | undefined;

  while (true) {
    const url = new URL(`${NINJAONE_BASE_URL}/api/v2/devices`);
    url.searchParams.set("pageSize", String(NINJAONE_PAGE_SIZE));
    if (after) url.searchParams.set("after", after);

    const res = await fetchWithTimeout(
      url,
      {
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
        },
      },
      NINJAONE_TIMEOUT_MS,
      `NinjaOne devices after ${after ?? "start"}`
    );

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(`NinjaOne /api/v2/devices failed: ${res.status} ${JSON.stringify(data)}`);
    }

    const page = listFromResponse(data);
    out.push(...page);
    if (page.length < NINJAONE_PAGE_SIZE) break;

    const lastId = valueToString(page[page.length - 1]?.id);
    if (!lastId || lastId === after) break;
    after = lastId;
  }

  return out;
}

async function enrichDevice(token: string, device: NinjaOneDeviceRecord): Promise<NinjaOneDeviceRecord> {
  const id = valueToString(device.id);
  if (!id || !NINJAONE_ENRICH_DEVICE_DETAILS) return device;

  const [details, customFields, lastLoggedOnUser] = await Promise.all([
    fetchNinjaOneJson(token, `/api/v2/device/${encodeURIComponent(id)}`, `NinjaOne device ${id} details`).catch(() => null),
    fetchNinjaOneJson(token, `/api/v2/device/${encodeURIComponent(id)}/custom-fields`, `NinjaOne device ${id} custom fields`).catch(() => null),
    fetchNinjaOneJson(token, `/api/v2/device/${encodeURIComponent(id)}/last-logged-on-user`, `NinjaOne device ${id} last logged-on user`).catch(() => null),
  ]);

  return {
    ...(details != null && typeof details === "object" && !Array.isArray(details) ? details as Record<string, unknown> : {}),
    ...device,
    customFields,
    lastLoggedOnUser,
  };
}

async function enrichDevices(token: string, devices: NinjaOneDeviceRecord[]): Promise<NinjaOneDeviceRecord[]> {
  if (!NINJAONE_ENRICH_DEVICE_DETAILS || devices.length === 0) return devices;
  const out: NinjaOneDeviceRecord[] = new Array(devices.length);
  let next = 0;

  async function worker(): Promise<void> {
    while (true) {
      const index = next;
      next += 1;
      if (index >= devices.length) return;
      out[index] = await enrichDevice(token, devices[index]);
    }
  }

  await Promise.all(Array.from({ length: Math.min(NINJAONE_ENRICH_CONCURRENCY, devices.length) }, () => worker()));
  return out;
}

function normalizeDevice(record: NinjaOneDeviceRecord): NormalizedNinjaOneDevice | null {
  const id = valueToString(record.id);
  if (!id) return null;
  return {
    id,
    displayName: valueToString(record.displayName),
    systemName: valueToString(record.systemName),
    dnsName: valueToString(record.dnsName),
    netbiosName: valueToString(record.netbiosName),
    organizationId: valueToString(record.organizationId),
    locationId: valueToString(record.locationId),
    nodeClass: valueToString(record.nodeClass),
    approvalStatus: valueToString(record.approvalStatus),
    offline: typeof record.offline === "boolean" ? record.offline : undefined,
    lastContact: valueToString(record.lastContact),
    lastUpdate: valueToString(record.lastUpdate),
    likelyUser: findLikelyUser(record),
    loginHistoryCheckedAt: record.lastLoggedOnUser != null && typeof record.lastLoggedOnUser === "object" && !Array.isArray(record.lastLoggedOnUser)
      ? new Date() : undefined,
    detailsJson: JSON.stringify(record),
  };
}

export async function syncNinjaOneToDb(): Promise<NinjaOneSyncResult> {
  const token = await getNinjaOneAccessToken();
  const fetchedDevices = await fetchAllNinjaOneDevices(token);
  const enrichedDevices = await enrichDevices(token, fetchedDevices);
  const now = new Date();
  const normalized = enrichedDevices.map(normalizeDevice).filter((device): device is NormalizedNinjaOneDevice => Boolean(device));
  const syncedIds = new Set(normalized.map((device) => device.id));

  let upserted = 0;
  for (const device of normalized) {
    const observation = loginFromSnapshot(JSON.parse(device.detailsJson).lastLoggedOnUser, now);
    await prisma.$transaction(async (tx) => {
      await tx.ninjaOneDevice.upsert({
        where: { id: device.id },
        update: {
          displayName: device.displayName,
          systemName: device.systemName,
          dnsName: device.dnsName,
          netbiosName: device.netbiosName,
          organizationId: device.organizationId,
          locationId: device.locationId,
          nodeClass: device.nodeClass,
          approvalStatus: device.approvalStatus,
          offline: device.offline,
          lastContact: device.lastContact,
          lastUpdate: device.lastUpdate,
          likelyUser: device.likelyUser,
          detailsJson: device.detailsJson,
          lastSyncedAt: now,
          loginHistoryCheckedAt: device.loginHistoryCheckedAt,
        },
        create: {
          ...device,
          lastSyncedAt: now,
          loginHistoryStartedAt: device.loginHistoryCheckedAt,
        },
      });
      if (device.loginHistoryCheckedAt) {
        await tx.ninjaOneDevice.updateMany({
          where: { id: device.id, loginHistoryStartedAt: null },
          data: { loginHistoryStartedAt: device.loginHistoryCheckedAt },
        });
      }
      if (observation) {
        await tx.ninjaOneLoginObservation.createMany({
          data: [{ deviceId: device.id, ...observation, firstSeenAt: now }],
          skipDuplicates: true,
        });
      }
    });
    upserted += 1;
  }

  const staleDevices = await prisma.ninjaOneDevice.findMany({
    select: { id: true },
  });
  const staleIds = staleDevices.map((device) => device.id).filter((id) => !syncedIds.has(id));
  let removed = 0;
  for (const staleChunk of chunks(staleIds, 500)) {
    removed += (await prisma.ninjaOneDevice.deleteMany({ where: { id: { in: staleChunk } } })).count;
  }
  await prisma.ninjaOneLoginObservation.deleteMany({
    where: { loggedOnAt: { lt: new Date(now.getTime() - 90 * 86_400_000) } },
  });

  console.info(`[ninjaone] Synced ${upserted} device(s); removed ${removed} stale device(s).`);
  return { fetched: fetchedDevices.length, upserted, removed };
}
