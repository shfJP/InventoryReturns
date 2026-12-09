import { unassignedImportActions } from "@/lib/missing-reftab-policy";
import { NextRequest, NextResponse } from "next/server";
import { getAccessProfile } from "@/lib/access-control";
import { prisma } from "@/lib/db";
import { getOwnerReconciliationResult } from "@/lib/owner-reconciliation";
import { outstandingJobStatuses } from "@/lib/ownership-review";
import { excludeReservedReconciliation } from "@/lib/reconciliation-scope";
import { buildReconciliationWorkbook, mergeReconciliationCompletions, reconciliationHistoryDiagnostics } from "@/lib/reconciliation-report";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  const access = await getAccessProfile(req);
  if (!access?.canReconcile) {
    return NextResponse.json({ error: "Forbidden: reconciliation access is required" }, { status: 403 });
  }
  try {
    // Recompute across all pages, retaining completion history for retired devices.
    const [result, audits, decisions, reftab, ninja, reservedJobs] = await Promise.all([
      getOwnerReconciliationResult(),
      prisma.reconciliationAudit.findMany({
        select: { assetTag: true, ninjaDeviceId: true, action: true, status: true, completedAt: true, actorName: true, decisionId: true },
        orderBy: { completedAt: "desc" },
      }),
      prisma.reconciliationDecision.findMany({
        select: {
          id: true, assetTag: true, ninjaDeviceId: true, decision: true, reason: true,
          createdAt: true, decidedByName: true, decidedByEmployeeId: true,
        },
      }),
      prisma.equipmentAssignment.aggregate({ _max: { lastSyncedAt: true } }),
      prisma.ninjaOneDevice.aggregate({ _max: { lastSyncedAt: true } }),
      prisma.reconciliationJob.findMany({
        where: { OR: [
          { action: "decommission-missing-asset", status: { in: [...outstandingJobStatuses, "SUCCEEDED"] } },
          { action: { in: [...unassignedImportActions] }, status: { in: outstandingJobStatuses } },
        ] },
        select: { ninjaDeviceId: true, assetTag: true },
      }),
    ]);
    const { reportItems } = excludeReservedReconciliation(result,
      new Set(reservedJobs.map((job) => job.ninjaDeviceId)), new Set(reservedJobs.map((job) => job.assetTag)));
    const generatedAt = new Date();
    const buffer = await buildReconciliationWorkbook({
      items: reportItems, audits: mergeReconciliationCompletions(audits, decisions), generatedAt,
      reftabSyncedAt: reftab._max.lastSyncedAt, ninjaSyncedAt: ninja._max.lastSyncedAt,
      historyDiagnostics: reconciliationHistoryDiagnostics(audits, decisions, generatedAt),
    });
    return new Response(new Uint8Array(buffer), {
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="reconciliation-report-${generatedAt.toISOString().slice(0, 10)}.xlsx"`,
        "Cache-Control": "no-store, max-age=0",
      },
    });
  } catch (error) {
    console.error("[reconciliation-export] Failed", error);
    return NextResponse.json({ error: "Failed to generate reconciliation Excel report. Please try again." }, { status: 500 });
  }
}
