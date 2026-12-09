import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { missingReftabRecipient, unassignedImportActions } from "@/lib/missing-reftab-policy";
import { fetchReftabCategories } from "@/lib/ref-tab";
import { getCachedOwnerReconciliationResult, getSavedReviewRow } from "@/lib/owner-reconciliation-cache";
import { assertReviewAvailable, completedDecommissionJob, deferHours, hidesReviewedItem, lockReviewItem, markReviewChanged, reservedJobsSince, ReviewConflict, reviewRevision } from "@/lib/ownership-review";
import { getAccessProfile } from "@/lib/access-control";
import { enqueueReconciliation, outstandingJobStatuses } from "@/lib/reconciliation-jobs";
import { scopeReconciliation, excludeReservedReconciliation, matchedQueueRows } from "@/lib/reconciliation-scope";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const approveSchema = z.object({
  action: z.enum(["reassign-owner", ...unassignedImportActions, "add-missing-asset", "decommission-missing-asset", "record-decision"]).default("reassign-owner"),
  assetTag: z.string().min(1),
  ninjaDeviceId: z.string().min(1),
  serial: z.string().nullable().optional(),
  model: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  categoryId: z.string().min(1).optional(),
  ownerEmployeeId: z.string().min(1).optional(),
  ownerEmail: z.string().email().optional(),
  decision: z.enum(["YES", "NO", "UNSURE", "DEFER"]).optional(),
  reason: z.string().max(500).optional(),
  notes: z.string().max(2_000).optional(),
});

export async function GET(req: NextRequest) {
  const access = await getAccessProfile(req);
  if (!access?.canReconcile) {
    return NextResponse.json({ error: "Forbidden: reconciliation access is required" }, { status: 403 });
  }

  try {
    const jobId = req.nextUrl.searchParams.get("job");
    if (jobId) {
      const job = await prisma.reconciliationJob.findUnique({ where: { id: jobId } });
      if (!job) return NextResponse.json({ error: "Reconciliation job not found" }, { status: 404 });
      return NextResponse.json({ jobId: job.id, status: job.status,
        ...(job.resultJson ? { result: JSON.parse(job.resultJson) } : {}),
        error: job.error }, { headers: { "Cache-Control": "no-store" } });
    }
    const jobForAsset = req.nextUrl.searchParams.get("jobForAsset");
    if (jobForAsset === "1") {
      const assetTag = req.nextUrl.searchParams.get("assetTag")?.trim();
      const ninjaDeviceId = req.nextUrl.searchParams.get("ninjaDeviceId")?.trim();
      if (!assetTag || !ninjaDeviceId) {
        return NextResponse.json({ error: "assetTag and ninjaDeviceId are required" }, { status: 400 });
      }
      // Use the same reservation identities as the review list. The client
      // still requires both keys to acknowledge a particular submission.
      const identity = [{ assetTag }, { ninjaDeviceId }];
      const job = await prisma.reconciliationJob.findFirst({
        where: { OR: identity, AND: { OR: [
          { status: { in: outstandingJobStatuses } }, completedDecommissionJob,
          { action: { in: [...unassignedImportActions] }, status: "SUCCEEDED", assetTag, ninjaDeviceId },
        ] } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: { id: true, assetTag: true, ninjaDeviceId: true, status: true, action: true, error: true, recipientEmail: true, categoryId: true },
      });
      if (job) {
        const { id: jobId, ...details } = job;
        return NextResponse.json({ reserved: true, jobId, ...details }, { headers: { "Cache-Control": "no-store" } });
      }
      const workflow = await prisma.hardwareDecommission.findFirst({
        where: { OR: identity }, select: { id: true, status: true },
      });
      if (workflow) return NextResponse.json({ reserved: true, workflowId: workflow.id, status: workflow.status },
        { headers: { "Cache-Control": "no-store" } });
      return NextResponse.json({ error: "No saved action found for this item" }, { status: 404 });
    }
    if (req.nextUrl.searchParams.get("jobs") === "1") {
      const page = Math.max(1, Math.min(10_000, Number(req.nextUrl.searchParams.get("page")) || 1));
      if (!Number.isInteger(page)) return NextResponse.json({ error: "Invalid page" }, { status: 400 });
      const q = (req.nextUrl.searchParams.get("q") ?? "").trim().slice(0, 200);
      const where = q ? { OR: ["assetTag", "ninjaDeviceId", "actorName", "recipientEmail"].map((field) =>
        ({ [field]: { contains: q, mode: "insensitive" as const } })) } : {};
      const [jobs, total, heartbeat] = await Promise.all([
        prisma.reconciliationJob.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (page - 1) * 25, take: 25 }),
        prisma.reconciliationJob.count({ where }),
        prisma.appSetting.findUnique({ where: { key: "reconciliation-worker-heartbeat" } }),
      ]);
      return NextResponse.json({ jobs, total, workerOnline: Boolean(heartbeat && Date.now() - Number(heartbeat.value) < 60_000) },
        { headers: { "Cache-Control": "no-store" } });
    }
    if (req.nextUrl.searchParams.get("audit") === "1") {
      const page = Number(req.nextUrl.searchParams.get("page") ?? "1");
      if (!Number.isSafeInteger(page) || page < 1 || page > 10_000) {
        return NextResponse.json({ error: "Invalid audit page" }, { status: 400 });
      }
      const query = (req.nextUrl.searchParams.get("q") ?? "").trim().slice(0, 200);
      const searchWhere = query ? {
        OR: [
          "assetTag", "ninjaDeviceId", "actorName", "actorEmployeeId",
          "previousOwnerName", "previousOwnerEmployeeId", "proposedOwnerName", "proposedOwnerEmployeeId",
        ].map((field) => ({ [field]: { contains: query, mode: "insensitive" as const } }))
      } : {};
      const where = {
        ...searchWhere,
        ...(req.nextUrl.searchParams.get("jobId") ? { jobId: req.nextUrl.searchParams.get("jobId")! } : {}),
        ...(req.nextUrl.searchParams.get("view") === "automated"
          ? { actorEmployeeId: { startsWith: "system:" } } : {}),
      };
      const [total, rows] = await prisma.$transaction([
        prisma.reconciliationAudit.count({ where }),
        prisma.reconciliationAudit.findMany({
          where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (page - 1) * 25, take: 25,
        }),
      ]);
      const jobIds = [...new Set(rows.flatMap(row => row.jobId ? [row.jobId] : []))];
      const linkedJobs = jobIds.length ? await prisma.reconciliationJob.findMany({
        where: { id: { in: jobIds } }, select: { id: true, status: true, nextAttemptAt: true },
      }) : [];
      const jobsById = new Map(linkedJobs.map(job => [job.id, job]));
      return NextResponse.json({
        rows: rows.map(row => ({ ...row, savedJob: row.jobId ? jobsById.get(row.jobId) : undefined })),
        total, page, pageSize: 25,
      });
    }
    if (req.nextUrl.searchParams.get("categories") === "1") {
      const categories = await fetchReftabCategories();
      return NextResponse.json({ categories });
    }

    // Read the revision before the list so a concurrent commit will trigger
    // another refresh even if this response observed the earlier state.
    const revision = await reviewRevision();
    if (revision === req.nextUrl.searchParams.get("since")) {
      return new NextResponse(null, { status: 204, headers: { "Cache-Control": "no-store" } });
    }
    const cached = await getCachedOwnerReconciliationResult(req.nextUrl.searchParams.get("refresh") === "1");
    const automated = req.nextUrl.searchParams.get("view") === "automated";
    const reservations = await prisma.reconciliationJob.findMany({ where: reservedJobsSince(new Date(cached.generatedAt)), select: { ninjaDeviceId: true, assetTag: true, status: true } });
    // A saved decommission reserves the device immediately, including failed
    // and retryable records. Staff should resolve the saved action in
    // Actions & Audit instead of seeing the device reappear as new review
    // work after a timeout or external API failure.
    const decommissions = await prisma.hardwareDecommission.findMany({ select: { ninjaDeviceId: true, assetTag: true } });
    const originalList = scopeReconciliation(cached.result, req.nextUrl.searchParams.get("view") === "no-owner-signal" ? "no-owner-signal" : automated);
    const outstanding = reservations.filter((item) => outstandingJobStatuses.includes(item.status));
    const scoped = excludeReservedReconciliation(
      originalList,
      new Set([...reservations, ...decommissions].map((item) => item.ninjaDeviceId)),
      new Set([...reservations, ...decommissions].map((item) => item.assetTag)));
    const automationRun = automated ? await prisma.appSetting.findUnique({ where: { key: "scheduled-maintenance:last-run" } }) : null;
    const decisions = await prisma.reconciliationDecision.findMany({
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { assetTag: true, ninjaDeviceId: true, decision: true, createdAt: true, reason: true },
    });
    const latestDecisionByKey = new Map<string, typeof decisions[number]>();
    for (const decision of decisions) {
      const key = `${decision.assetTag}\u0000${decision.ninjaDeviceId}`;
      if (!latestDecisionByKey.has(key)) latestDecisionByKey.set(key, decision);
    }
    const includeDecided = req.nextUrl.searchParams.get("includeDecided") === "1";
    const rows = includeDecided
      ? scoped.rows
      : scoped.rows.filter((row) => automated || !hidesReviewedItem(latestDecisionByKey.get(`${row.assetTag}\u0000${row.ninjaDevice.id}`)));
    return NextResponse.json({
      ...scoped,
      savedActions: {
        outstanding: outstanding.length,
        matched: matchedQueueRows(originalList, outstanding),
        retrying: reservations.filter((item) => item.status === "FAILED").length,
        held: reservations.filter((item) => ["REVIEW_REQUIRED", "BLOCKED"].includes(item.status)).length,
      },
      automationRun: automationRun ? JSON.parse(automationRun.value) : null,
      rows,
      ...(req.nextUrl.searchParams.get("view") === "manual" ? { reportItems: undefined } : {}),
      summary: { ...scoped.summary, mismatchCount: rows.length },
      count: rows.length,
      decisionCount: latestDecisionByKey.size,
      revision, deferHours: deferHours(),
      cache: { generatedAt: cached.generatedAt, expiresAt: cached.expiresAt, hit: cached.cacheHit },
    });
  } catch (e) {
    console.error("[owner-reconciliation] GET failed", e);
    return NextResponse.json({ error: e instanceof Error ? e.message : "Failed to load owner reconciliation" }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  const access = await getAccessProfile(req);
  if (!access?.canReconcile) {
    return NextResponse.json({ error: "Forbidden: reconciliation access is required" }, { status: 403 });
  }

  const actor = {
    actorEmployeeId: access.user.employeeId,
    actorName: access.user.displayName,
    actorEmail: access.user.email,
  };
  try {
    const raw = await req.json().catch(() => ({}));
    const parsed = approveSchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json({ error: "Invalid body", details: parsed.error.flatten() }, { status: 400 });
    }

    if (parsed.data.action === "record-decision") {
      if (!parsed.data.decision) {
        return NextResponse.json({ error: "Decision is required" }, { status: 400 });
      }
      const { row, generatedAt } = await getSavedReviewRow("rows", parsed.data.assetTag, parsed.data.ninjaDeviceId);
      if (parsed.data.ownerEmail && missingReftabRecipient(row)?.email !== parsed.data.ownerEmail) {
        throw new ReviewConflict("The proposed owner changed. Refresh Ownership Review.");
      }
      if (parsed.data.decision === "YES") {
        return NextResponse.json({ error: "Use reassign-owner to approve and write the ownership change to Reftab." }, { status: 400 });
      }
      const decisionValue = parsed.data.decision;
      const saved = await prisma.$transaction(async (tx) => {
        await lockReviewItem(tx, parsed.data);
        await assertReviewAvailable(tx, parsed.data, new Date(generatedAt));
        let correctionRequestId: string | null = null;
        if (parsed.data.decision === "NO" || parsed.data.decision === "UNSURE") {
          const correction = await tx.correctionRequest.create({
            data: {
              source: "owner_reconciliation",
              assetTag: row.assetTag,
              subjectEmployeeId: row.ninjaOwner.employeeId,
              currentOwnerEmployeeId: row.reftabOwnerEmployeeId,
              proposedOwnerEmployeeId: row.ninjaOwner.employeeId,
              ninjaDeviceId: row.ninjaDevice.id,
              reason: parsed.data.reason?.trim() || (parsed.data.decision === "NO" ? "Suggested owner rejected" : "Owner requires investigation"),
              details: parsed.data.notes?.trim() || null,
              requesterEmployeeId: access.user.employeeId,
              requesterName: access.user.displayName,
              requesterEmail: access.user.email,
              status: "OPEN",
              auditEvents: {
                create: {
                  action: "CREATED_FROM_RECONCILIATION",
                  newStatus: "OPEN",
                  note: parsed.data.reason?.trim() || null,
                  actorEmployeeId: access.user.employeeId,
                  actorName: access.user.displayName,
                },
              },
            },
          });
          correctionRequestId = correction.id;
        }
        const decision = await tx.reconciliationDecision.create({
          data: {
            assetTag: row.assetTag,
            ninjaDeviceId: row.ninjaDevice.id,
            currentOwnerEmployeeId: row.reftabOwnerEmployeeId,
            proposedOwnerEmployeeId: row.ninjaOwner.employeeId,
            decision: decisionValue,
            reason: parsed.data.reason?.trim() || null,
            notes: parsed.data.notes?.trim() || null,
            decidedByEmployeeId: access.user.employeeId,
            decidedByName: access.user.displayName,
            correctionRequestId,
          },
        });
        await tx.reconciliationAudit.create({
          data: {
            ...actor,
            action: "record-decision", status: "SUCCEEDED",
            assetTag: row.assetTag, ninjaDeviceId: row.ninjaDevice.id,
            previousOwnerEmployeeId: row.reftabOwnerEmployeeId,
            previousOwnerName: row.reftabOwner?.displayName,
            proposedOwnerEmployeeId: row.ninjaOwner.employeeId,
            proposedOwnerName: row.ninjaOwner.displayName,
            decision: decisionValue, reason: parsed.data.reason?.trim() || null,
            decisionId: decision.id,
            notes: parsed.data.notes?.trim() || null,
            evidenceJson: JSON.stringify(row.ownerEvidence),
            correctionRequestId, completedAt: new Date(),
          }
        });
        await markReviewChanged(tx);
        return { decision, correctionRequestId };
      });
      return NextResponse.json({ ok: true, ...saved });
    }

    const review = await getSavedReviewRow(parsed.data.action === "reassign-owner" ? "rows" : "missingReftabRows",
      parsed.data.assetTag, parsed.data.ninjaDeviceId);
    if (parsed.data.ownerEmail && missingReftabRecipient(review.row)?.email !== parsed.data.ownerEmail) {
      throw new ReviewConflict("The proposed owner changed. Refresh Ownership Review.");
    }
    const job = await enqueueReconciliation({ ...parsed.data, action: parsed.data.action }, actor, review);
    return NextResponse.json({ jobId: job.id, status: job.status }, { status: 202 });
  } catch (e) {
    if (e instanceof ReviewConflict) return NextResponse.json({ error: e.message }, { status: 409 });
    console.error("[owner-reconciliation] POST failed", e);
    return NextResponse.json({ error: e instanceof Error ? e.message : "Owner reconciliation failed" }, { status: 500 });
  }
}
