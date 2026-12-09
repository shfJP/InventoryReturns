import type { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { prisma } from "./db";

const revisionKey = "ownership-review:revision";

export class ReviewConflict extends Error {}

export async function reviewRevision() {
  return (await prisma.appSetting.findUnique({ where: { key: revisionKey }, select: { value: true } }))?.value ?? "initial";
}

export async function markReviewChanged(tx: Prisma.TransactionClient) {
  const value = randomUUID();
  await tx.appSetting.upsert({ where: { key: revisionKey }, create: { key: revisionKey, value }, update: { value } });
}

type Item = { ninjaDeviceId: string; assetTag: string };
export async function lockReviewItem(tx: Prisma.TransactionClient, item: Item) {
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext('reconciliation-queue'), hashtext(${item.ninjaDeviceId}))`;
  await tx.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtext('reconciliation-queue-asset'), hashtext(${item.assetTag}))`;
}

export function deferHours() {
  return Math.max(Number(process.env.RECONCILIATION_DEFER_HOURS) || 24, 1);
}

export function hidesReviewedItem(decision?: { decision: string; createdAt: Date } | null) {
  return decision && (["NO", "UNSURE"].includes(decision.decision) ||
    (decision.decision === "DEFER" && decision.createdAt.getTime() > Date.now() - deferHours() * 3_600_000));
}

export const outstandingJobStatuses = ["QUEUED", "RUNNING", "FAILED", "REVIEW_REQUIRED", "BLOCKED"];

export const completedDecommissionJob = { action: "decommission-missing-asset", status: "SUCCEEDED" };

export function reservedJobsSince(snapshot: Date) {
  return { OR: [{ status: { in: outstandingJobStatuses } }, completedDecommissionJob, { status: "SUCCEEDED", completedAt: { gte: snapshot } }] };
}

// Called inside the same locked transaction that records the decision.
export async function assertReviewAvailable(tx: Prisma.TransactionClient, item: Item, snapshot: Date) {
  const identity = [{ ninjaDeviceId: item.ninjaDeviceId }, { assetTag: item.assetTag }];
  const [decision, job, decommission] = await Promise.all([
    tx.reconciliationDecision.findFirst({ where: { assetTag: item.assetTag, ninjaDeviceId: item.ninjaDeviceId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { decision: true, createdAt: true } }),
    tx.reconciliationJob.findFirst({ where: { OR: identity, AND: reservedJobsSince(snapshot) }, select: { id: true } }),
    tx.hardwareDecommission.findFirst({ where: { OR: identity }, select: { id: true } }),
  ]);
  if (job || decommission || hidesReviewedItem(decision)) {
    throw new ReviewConflict("Another decision has already been saved for this item. Check Actions & Audit.");
  }
}
