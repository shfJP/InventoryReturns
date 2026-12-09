import { prisma } from "./db";
import { getOwnerReconciliationResult, type OwnerReconciliationResult } from "./owner-reconciliation";
import { ReviewConflict } from "./ownership-review";

const KEY = "cache:ownerReconciliation:v8";
const INVALIDATED = `${KEY}:invalidated`;

type CachedResult = {
  generatedAt: string;
  expiresAt: string;
  result: OwnerReconciliationResult;
};

function ttlMilliseconds(): number {
  const minutes = Math.max(Number(process.env.OWNER_RECONCILIATION_CACHE_MINUTES) || 240, 5);
  return minutes * 60_000;
}

export async function invalidateOwnerReconciliationCache(): Promise<void> {
  // Keep the snapshot available to staff already reviewing it. The next list
  // request rebuilds it, while a decision POST reads only the reviewed row.
  const value = new Date().toISOString();
  await prisma.appSetting.upsert({ where: { key: INVALIDATED }, create: { key: INVALIDATED, value }, update: { value } });
}

export async function getSavedReviewRow<K extends "rows" | "missingReftabRows">(section: K, assetTag: string, deviceId: string) {
  type Row = OwnerReconciliationResult[K][number];
  const [match] = await prisma.$queryRaw<Array<{ row: Row; generatedAt: string }>>`
    SELECT item AS row, snapshot->>'generatedAt' AS "generatedAt"
    FROM (SELECT value::json AS snapshot FROM "AppSetting" WHERE key = ${KEY}) cache,
      LATERAL json_array_elements(snapshot->'result'->${section}::text) AS items(item)
    WHERE item->>'assetTag' = ${assetTag} AND item->'ninjaDevice'->>'id' = ${deviceId}
    LIMIT 1`;
  if (!match) throw new ReviewConflict("This item is no longer in the saved review list. Refresh Ownership Review.");
  return match;
}

export async function getCachedOwnerReconciliationResult(force = false): Promise<CachedResult & { cacheHit: boolean }> {
  if (!force) {
    const [row, invalidated] = await Promise.all([KEY, INVALIDATED].map((key) => prisma.appSetting.findUnique({ where: { key } })));
    if (row) {
      try {
        const cached = JSON.parse(row.value) as CachedResult;
        if (cached.result && (!invalidated || cached.generatedAt > invalidated.value) && new Date(cached.expiresAt).getTime() > Date.now()) {
          return { ...cached, cacheHit: true };
        }
      } catch {
        // Replace invalid/legacy cache below.
      }
    }
  }

  const generatedAt = new Date();
  const result = await getOwnerReconciliationResult();
  const payload: CachedResult = {
    generatedAt: generatedAt.toISOString(),
    expiresAt: new Date(generatedAt.getTime() + ttlMilliseconds()).toISOString(),
    result,
  };
  await prisma.appSetting.upsert({
    where: { key: KEY },
    create: { key: KEY, value: JSON.stringify(payload) },
    update: { value: JSON.stringify(payload) },
  });
  return { ...payload, cacheHit: false };
}
