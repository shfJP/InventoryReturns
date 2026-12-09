"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { isLoggedIn } from "@/lib/auth-session";
import { formatContactTimestamp } from "@/lib/date-time";
import type { OwnerLoginEvidence } from "@/lib/ninja-login-evidence";
import { OwnerEvidence } from "./owner-evidence";

import { decommissionEligibility } from "@/lib/decommission-policy";
import { HardwareDecommissionPanel, type DecommissionCandidate } from "./hardware-decommission-panel";
import { BatchDecommission } from "./batch-decommission";
import { HOUSE_REFTAB_EMAIL, inactiveOwnerImportNote, isUnassignedImport, missingReftabRecipient, type UnassignedImportAction } from "@/lib/missing-reftab-policy";
import { SelectedDeviceImport } from "./selected-device-import";
import { canImportSharedPc, canImportUnassigned } from "@/lib/automatic-owner-policy";
import type { MissingReftabAssetRow } from "@/lib/owner-reconciliation";
import { enqueueReconciliationAction as postJsonWithTimeout, readReconciliationResponse as readResponseJson } from "@/lib/reconciliation-request";
import { runReconciliationBatch } from "@/lib/reconciliation-batch";

type UserSummary = {
  employeeId: string;
  displayName: string;
  email: string;
  upn: string | null;
  isActive: boolean;
};

type ImportAction = "add-missing-asset" | UnassignedImportAction;

type OwnerReconciliationRow = {
  id: string;
  assetTag: string;
  aid: string | null;
  serial: string | null;
  model: string | null;
  title: string | null;
  category: string | null;
  reftabOwner: UserSummary | null;
  reftabOwnerEmployeeId: string;
  ninjaOwner: UserSummary;
  ninjaOwnerRaw: string;
  ninjaDevice: {
    id: string;
    displayName: string | null;
    systemName: string | null;
    dnsName: string | null;
    netbiosName: string | null;
    offline: boolean | null;
    lastContact: string | null;
    lastUpdate: string | null;
  };
  matchReason: string;
  confidence: number;
  ownerEvidence: OwnerLoginEvidence;
};

type CategoryOption = {
  categoryId: string;
  name: string;
};

type ApiResponse = {
  revision: string;
  savedActions?: { outstanding: number; retrying: number; held: number; matched: { mismatches: string[]; missing: string[] } };
  rows: OwnerReconciliationRow[];
  missingReftabRows: MissingReftabAssetRow[];
  count: number;
  summary: {
    equipmentCount: number;
    ninjaDeviceCount: number;
    matchedDeviceCount: number;
    missingReftabCount: number;
    missingNinjaOwnerCount: number;
    unresolvedNinjaOwnerCount: number;
    inactiveNinjaOwnerCount: number;
    alreadyMatchedOwnerCount: number;
    mismatchCount: number;
  };
  cache?: {
    generatedAt: string;
    expiresAt: string;
    hit: boolean;
  };
  deferHours?: number;
};

const MISMATCH_PAGE_SIZE = 25;

function ownerLabel(owner: UserSummary | null, fallbackEmployeeId: string) {
  if (!owner) return fallbackEmployeeId;
  return `${owner.displayName} (${owner.employeeId})`;
}

function deviceLabel(row: { ninjaDevice: OwnerReconciliationRow["ninjaDevice"] }) {
  return row.ninjaDevice.displayName ?? row.ninjaDevice.systemName ?? row.ninjaDevice.dnsName ?? row.ninjaDevice.netbiosName ?? row.ninjaDevice.id;
}

function responseErrorMessage(data: Record<string, unknown>, fallback: string): string {
  return typeof data.error === "string" && data.error.trim() ? data.error : fallback;
}

async function fetchReftabCategories(): Promise<CategoryOption[]> {
  const res = await fetch("/api/admin/owner-reconciliation?categories=1");
  const data = await readResponseJson(res);
  if (!res.ok) throw new Error(responseErrorMessage(data, "Failed to load Reftab categories"));
  return Array.isArray(data.categories) ? data.categories as CategoryOption[] : [];
}

function ownerStatusLabel(status: MissingReftabAssetRow["ownerStatus"]) {
  return {
    active: "Active directory owner",
    missing: "No owner signal",
    unresolved: "Owner not in directory",
    inactive: "Inactive owner",
  }[status];
}

export default function OwnerReconciliationPage() {
  const router = useRouter();
  const [rows, setRows] = useState<OwnerReconciliationRow[]>([]);
  const [loading, setLoading] = useState(true);
  const actionLock = useRef(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [selectedMissing, setSelectedMissing] = useState<Set<string>>(new Set());
  const [results, setResults] = useState<{ assetTag: string; detail: string; failed?: boolean }[]>([]);
  const [progress, setProgress] = useState<string | null>(null);
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [missingFilter, setMissingFilter] = useState("all");
  const [summary, setSummary] = useState<ApiResponse["summary"] | null>(null);
  const [savedActions, setSavedActions] = useState<ApiResponse["savedActions"]>();
  const [missingReftabRows, setMissingReftabRows] = useState<MissingReftabAssetRow[]>([]);
  const missingRowsRef = useRef(missingReftabRows);
  const revision = useRef<string | null>(null);
  const snapshotEpoch = useRef(0);
  const lastFullRead = useRef(0);
  const [categoryImport, setCategoryImport] = useState<{ row: MissingReftabAssetRow; action: ImportAction } | null>(null);
  const categoryModalRow = categoryImport?.row ?? null;
  const [categories, setCategories] = useState<CategoryOption[]>([]);
  const [categoryLoading, setCategoryLoading] = useState(false);
  const [selectedCategoryId, setSelectedCategoryId] = useState("");
  const [categoryError, setCategoryError] = useState<string | null>(null);
  const [mismatchPage, setMismatchPage] = useState(1);
  const [cache, setCache] = useState<ApiResponse["cache"] | null>(null);
  const [deferHours, setDeferHours] = useState(24);
  const [auditRefresh, setAuditRefresh] = useState(0);
  const [houseImportBusy, setHouseImportBusy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [decommissionCandidate, setDecommissionCandidate] = useState<DecommissionCandidate | null>(null);
  const dismissDecommission = useCallback(() => setDecommissionCandidate(null), []);
  const refreshAudit = useCallback(() => {
    // Recheck reservations on the next poll even if a legacy workflow or a
    // lost response didn't deliver a new queue revision to this browser.
    snapshotEpoch.current++;
    revision.current = null;
    setAuditRefresh((value) => value + 1);
  }, []);
  const reserveDecommissions = useCallback((deviceIds: string[]) => {
    snapshotEpoch.current++;
    const removed = missingRowsRef.current.filter((row) => deviceIds.includes(row.ninjaDevice.id));
    missingRowsRef.current = missingRowsRef.current.filter((row) => !deviceIds.includes(row.ninjaDevice.id));
    setMissingReftabRows(missingRowsRef.current);
    setSelectedMissing((previous) => {
      const next = new Set(previous);
      for (const id of deviceIds) next.delete(id);
      return next;
    });
    setSummary((previous) => previous ? {
      ...previous, missingReftabCount: Math.max(0, previous.missingReftabCount - removed.length),
      unresolvedNinjaOwnerCount: Math.max(0, previous.unresolvedNinjaOwnerCount - removed.filter((row) => row.ownerStatus === "unresolved").length),
      inactiveNinjaOwnerCount: Math.max(0, previous.inactiveNinjaOwnerCount - removed.filter((row) => row.ownerStatus === "inactive").length),
    } : previous);
  }, []);
  const missingAssetImported = useCallback((id: string) => reserveDecommissions([id]), [reserveDecommissions]);

  async function exportReport() {
    setExporting(true);
    setError(null);
    try {
      const response = await fetch("/api/admin/owner-reconciliation/export", { cache: "no-store" });
      if (!response.ok) {
        const data = await readResponseJson(response);
        throw new Error(responseErrorMessage(data, "Failed to export reconciliation report"));
      }
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = response.headers.get("Content-Disposition")?.match(/filename="([^"]+)"/)?.[1] ?? "reconciliation-report.xlsx";
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to export reconciliation report");
    } finally {
      setExporting(false);
    }
  }

  const applyReview = useCallback((data: ApiResponse) => {
    revision.current = data.revision;
    lastFullRead.current = Date.now();
    const mismatchIds = new Set(data.rows.map((row) => row.id));
    const missingIds = new Set(data.missingReftabRows.map((row) => row.ninjaDevice.id));
    setSelected((previous) => new Set([...previous].filter((id) => mismatchIds.has(id))));
    setSelectedMissing((previous) => new Set([...previous].filter((id) => missingIds.has(id))));
    setCategoryImport((pending) => pending && missingIds.has(pending.row.ninjaDevice.id) ? pending : null);
    setDecommissionCandidate((row) => row && missingIds.has(row.ninjaDevice.id) ? row : null);
    setRows(data.rows);
    missingRowsRef.current = data.missingReftabRows;
    setMissingReftabRows(data.missingReftabRows);
    setSummary(data.summary);
    setSavedActions(data.savedActions);
    setCache(data.cache ?? null);
    setDeferHours(data.deferHours ?? 24);
  }, []);
  const load = useCallback(async (refresh = false) => {
    const epoch = ++snapshotEpoch.current;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/admin/owner-reconciliation?view=manual${refresh ? "&refresh=1" : ""}`, { cache: "no-store" });
      const data = await readResponseJson(res);
      if (!res.ok) throw new Error(responseErrorMessage(data, "Failed to load owner reconciliation"));
      if (epoch !== snapshotEpoch.current) return;
      applyReview(data as ApiResponse);
      if (refresh) setMessage("Reconciliation data recalculated.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Failed to load owner reconciliation");
    } finally {
      setLoading(false);
    }
  }, [applyReview]);

  useEffect(() => {
    if (!isLoggedIn()) {
      router.replace("/login");
      return;
    }
    void load();
  }, [load, router]);

  const filteredRows = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    if (!normalized) return rows;
    return rows.filter((row) =>
      [
        row.assetTag,
        row.serial,
        row.model,
        row.title,
        row.reftabOwner?.displayName,
        row.reftabOwner?.email,
        row.reftabOwnerEmployeeId,
        row.ninjaOwner.displayName,
        row.ninjaOwner.email,
        row.ninjaOwner.employeeId,
        row.ninjaOwnerRaw,
        deviceLabel(row),
      ]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(normalized))
    );
  }, [query, rows]);

  const mismatchPageCount = Math.max(1, Math.ceil(filteredRows.length / MISMATCH_PAGE_SIZE));
  const pagedRows = useMemo(() => {
    const start = (mismatchPage - 1) * MISMATCH_PAGE_SIZE;
    return filteredRows.slice(start, start + MISMATCH_PAGE_SIZE);
  }, [filteredRows, mismatchPage]);

  useEffect(() => {
    setMismatchPage(1);
  }, [query]);

  useEffect(() => {
    setMismatchPage((page) => Math.min(page, mismatchPageCount));
  }, [mismatchPageCount]);

  const filteredMissingRows = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return missingReftabRows.flatMap((row) => {
      const recipient = missingReftabRecipient(row);
      const canDecommission = decommissionEligibility(row.ninjaDevice).eligible;
      const shared = canImportSharedPc(row);
      if (missingFilter === "assigned" && !recipient) return [];
      if (missingFilter === "shared" && !shared) return [];
      const matchesSearch = !normalized || [
        row.assetTag,
        row.serial,
        row.model,
        row.title,
        row.ninjaOwner?.displayName,
        row.ninjaOwner?.email,
        row.ninjaOwner?.employeeId,
        row.ninjaOwnerRaw,
        deviceLabel(row),
      ]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(normalized));
      return matchesSearch ? [{ ...row, recipient, canDecommission, shared }] : [];
    });
  }, [query, missingFilter, missingReftabRows]);

  const selectableMissingRows = filteredMissingRows.filter((row) =>
    row.recipient || row.canDecommission || row.shared);
  const selectedVisibleMissingRows = selectableMissingRows.filter((row) => selectedMissing.has(row.id));
  const busy = houseImportBusy || approvingId !== null;
  useEffect(() => {
    if (loading) return;
    const controller = new AbortController();
    let active = false;
    async function poll() {
      if (active || document.hidden) return;
      active = true;
      const epoch = snapshotEpoch.current;
      try {
        const params = new URLSearchParams({ view: "manual" });
        if (revision.current && Date.now() - lastFullRead.current < 60_000) params.set("since", revision.current);
        const response = await fetch(`/api/admin/owner-reconciliation?${params}`, { cache: "no-store", signal: controller.signal });
        if (!response.ok || response.status === 204) return;
        const data = await response.json() as ApiResponse;
        if (!controller.signal.aborted && epoch === snapshotEpoch.current) applyReview(data);
      } catch {
        // A background refresh must not interrupt an active review.
      } finally { active = false; }
    }
    const timer = setInterval(poll, 2_000);
    window.addEventListener("focus", poll);
    document.addEventListener("visibilitychange", poll);
    return () => {
      controller.abort();
      clearInterval(timer);
      window.removeEventListener("focus", poll);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [applyReview, loading]);
  const blocked = busy || categoryModalRow !== null || decommissionCandidate !== null;
  function acquireAction() {
    if (actionLock.current) return false;
    actionLock.current = true;
    return true;
  }
  function releaseAction() { actionLock.current = false; }
  function reportResult(assetTag: string, detail: string, failed = false) {
    setResults((previous) => [...previous, { assetTag, detail, failed }]);
    setMessage(failed ? null : `${assetTag}: ${detail}`);
  }
  function toggleSelection(id: string, missing = false) {
    const update = missing ? setSelectedMissing : setSelected;
    update((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }
  async function performOwnerActions(targets: OwnerReconciliationRow[], decision?: "NO" | "UNSURE" | "DEFER") {
    if (!targets.length || actionLock.current || blocked) return;
    let reason: string | null = null;
    if (decision) {
      reason = window.prompt(`Reason for ${decision === "DEFER" ? "deferring" : "sending to the correction queue"} ${targets.length} selected item(s):`);
      if (reason === null) return;
    } else if (!window.confirm(`Queue owner changes for ${targets.length} item(s)? The background worker will check each asset in from its current owner and check it out to the listed recipient.\n\n${targets.map((row) => `${row.assetTag}: ${row.reftabOwner?.email ?? row.reftabOwnerEmployeeId} -> ${missingReftabRecipient(row)?.email ?? row.ninjaOwner.email}`).join("\n")}`)) return;
    if (!acquireAction()) return;
    setApprovingId(targets[0].id);
    setError(null);
    setMessage(null);
    let completed = 0;
    try {
      const outcome = await runReconciliationBatch(targets, async (row) => {
        setApprovingId(row.id);
        setProgress(`Saving decision ${completed + 1} of ${targets.length} for ${row.assetTag}.`);
        const { res, data } = await postJsonWithTimeout({
          action: decision ? "record-decision" : "reassign-owner",
          assetTag: row.assetTag, ninjaDeviceId: row.ninjaDevice.id,
          ownerEmail: missingReftabRecipient(row)?.email,
          ...(decision ? { decision, reason } : {}),
        });
        if (!res.ok) throw new Error(responseErrorMessage(data, "Reconciliation action failed"));
      }, (row) => {
        completed++;
        snapshotEpoch.current++;
        setRows((previous) => previous.filter((item) => item.id !== row.id));
        setSelected((previous) => { const next = new Set(previous); next.delete(row.id); return next; });
        reportResult(row.assetTag, decision === "DEFER" ? "Review deferred." : decision ? "Sent to the inventory correction queue." : `Queued owner change to ${missingReftabRecipient(row)?.email ?? row.ninjaOwner.email}.`);
      }, (row, cause) => {
        const detail = cause instanceof Error ? cause.message : "Action failed";
        reportResult(row.assetTag, detail, true);
        setError(`Stopped at ${row.assetTag}: ${detail} Check the audit history and Reftab before retrying. Remaining items were not processed.`);
      });
      setMessage(`${outcome.completed} of ${targets.length} decision(s) saved. Track execution in Actions & Audit.${outcome.stopped ? " Batch stopped; review the failed item before retrying." : ""}`);
    } finally {
      setProgress(null);
      releaseAction();
      setApprovingId(null);
      refreshAudit();
    }
  }
  async function approve(row: OwnerReconciliationRow) { await performOwnerActions([row]); }
  async function recordDecision(row: OwnerReconciliationRow, decision: "NO" | "UNSURE" | "DEFER") {
    await performOwnerActions([row], decision);
  }

  async function submitMissing(row: MissingReftabAssetRow, action: ImportAction, categoryId?: string) {
    const recipient = missingReftabRecipient(row);
    const unassigned = isUnassignedImport(action);
    if ((unassigned ? !canImportUnassigned(row, action) : !recipient) || houseImportBusy || !acquireAction()) return;

    setApprovingId(row.id);
    setProgress(`Saving decision for ${row.assetTag}.`);
    setError(null);
    setCategoryError(null);
    setMessage(null);
    try {
      const { res, data } = await postJsonWithTimeout({
        action,
        assetTag: row.assetTag,
        ninjaDeviceId: row.ninjaDevice.id,
        ownerEmail: unassigned ? undefined : recipient?.email,
        categoryId,
      });
      if (!res.ok) throw new Error(responseErrorMessage(data, "Failed to add Reftab asset"));
      missingAssetImported(row.ninjaDevice.id);
      const detail = action === "import-unassigned" ? "Queued for unassigned import."
        : action === "import-shared-pc" ? "Queued as an unassigned Shared PC." : `Queued creation and assignment to ${recipient?.email}.`;
      setMessage(`${row.assetTag}: ${detail} Track progress in Actions & Audit.`);
      reportResult(row.assetTag, detail);
      setCategoryImport(null);
      setSelectedCategoryId("");
    } catch (e) {
      const message = e instanceof Error ? e.message : "Failed to add Reftab asset";
      if (!categoryId && message.includes("Could not determine a Reftab category id")) {
        setError(null);
        setCategoryImport({ row, action });
        setCategories([]);
        setSelectedCategoryId("");
        setCategoryLoading(true);
        try {
          const fetchedCategories = await fetchReftabCategories();
          setCategories(fetchedCategories);
          setSelectedCategoryId(fetchedCategories[0]?.categoryId ?? "");
        } catch (categoryError) {
          setCategoryError(categoryError instanceof Error ? categoryError.message : "Failed to load Reftab categories");
        } finally {
          setCategoryLoading(false);
        }
      } else {
        reportResult(row.assetTag, message, true);
        if (categoryId) setCategoryError(message);
        else setError(message);
      }
    } finally {
      releaseAction();
      setProgress(null);
      setApprovingId(null);
      setAuditRefresh((value) => value + 1);
    }
  }

  async function addMissing(row: MissingReftabAssetRow, action: ImportAction) {
    if (actionLock.current || blocked) return;
    const recipient = missingReftabRecipient(row);
    const confirmed = window.confirm(action === "import-unassigned"
      ? `Queue ${row.assetTag} for import without a loan? Asset Notes will include “${inactiveOwnerImportNote}”`
      : action === "import-shared-pc"
      ? `Queue ${row.assetTag} as an unassigned Shared PC? Asset Notes will record “Shared or Non-User computer” and the last known NinjaOne user (${row.lastKnownLogin ?? row.ninjaOwnerRaw}).`
      : `Queue ${row.assetTag} for creation in Reftab and assignment to ${recipient?.email}?`);
    if (!confirmed) return;
    await submitMissing(row, action);
  }

  async function submitCategoryModal() {
    if (!categoryImport || !selectedCategoryId) return;
    await submitMissing(categoryImport.row, categoryImport.action, selectedCategoryId);
  }

  if (loading) return <div className="text-[var(--muted)]">Loading...</div>;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <Link href="/" className="text-sm text-[var(--muted)] hover:text-[var(--accent)]">&larr; Dashboard</Link>
        <button type="button" onClick={() => void exportReport()} disabled={exporting || houseImportBusy || approvingId !== null}
          title="Recalculate totals from latest synced data and export all items, regardless of search or page"
          className="btn-secondary whitespace-nowrap disabled:opacity-50">
          {exporting ? "Calculating export..." : "Export Excel report"}
        </button>
      </div>

      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-[var(--text)]">Active Employee Owner Reconciliation</h1>
          <p className="text-sm text-[var(--muted)]">House assignments, eligible -LT owner changes, and eligible offline decommissions appear in <Link href="/admin/automated-reconciliation" className="text-[var(--accent)] underline">Automated Reconciliation</Link>. Devices without an owner signal appear in <Link href="/admin/no-owner-signal" className="text-[var(--accent)] underline">No Owner Signal</Link>. Counts here cover manual review. Excel reports include the full inventory.</p>
          <p className="text-[var(--muted)]">{rows.length} owner mismatch{rows.length === 1 ? "" : "es"}, {missingReftabRows.length} missing from Reftab</p>
          {cache && <p className="mt-1 text-xs text-[var(--muted)]">Calculated {new Date(cache.generatedAt).toLocaleString()} · {cache.hit ? "cached result" : "fresh result"} · deferred reviews return after {deferHours} hour(s)</p>}
        </div>
        <div className="flex w-full flex-wrap gap-2 sm:w-auto">
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search"
            className="input-search"
          />
          <button type="button" onClick={() => void load(true)} disabled={blocked} className="btn-secondary whitespace-nowrap disabled:opacity-50">
            Recalculate
          </button>
        </div>
      </div>

      <div className="text-sm">
        <Link href="/admin/reconciliation-actions" className="text-[var(--accent)] underline">View saved decisions in Actions &amp; Audit</Link>
        {savedActions && (savedActions.matched.mismatches.length + savedActions.matched.missing.length > 0) && (
          <p>{savedActions.matched.mismatches.length + savedActions.matched.missing.length} items excluded from manual review because they already have a saved action.</p>
        )}
      </div>
      {error && <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4 text-red-700">{error}</div>}
      {message && <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-emerald-800">{message}</div>}
      {(progress || results.length > 0) && (
        <div className="sticky top-2 z-20 rounded-lg border border-[var(--border)] bg-white p-4 shadow-lg">
          <p role="status" aria-live="polite" className="font-medium">{progress ?? message ?? "Recent action results"}</p>
          {results.length > 0 && <details open={!busy} className="mt-2 text-sm">
            <summary className="cursor-pointer">Action results ({results.length})</summary>
            <ul className="mt-2 max-h-40 overflow-y-auto space-y-1">
              {results.map((result, index) => <li key={index} className={result.failed ? "text-red-700" : "text-emerald-800"}>
                <strong>{result.assetTag}</strong> · {result.failed ? "Needs review: " : "Decision saved: "}{result.detail}
              </li>)}
            </ul>
          </details>}
        </div>
      )}
      {summary && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <SummaryPill label="Missing Reftab" value={missingReftabRows.length} />
          <SummaryPill label="Owner not in directory" value={summary.unresolvedNinjaOwnerCount} />
          <SummaryPill label="Inactive owner" value={summary.inactiveNinjaOwnerCount} />
          <SummaryPill label="Mismatches" value={rows.length} />
        </div>
      )}

      <section className="overflow-hidden rounded-lg border border-[var(--border)] bg-white shadow-sm">
        <div className="border-b border-[var(--border)] bg-[var(--table-header-bg)] px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold uppercase tracking-wide text-[var(--muted)]">NinjaOne owner mismatches</h2>
            <span className="text-sm text-[var(--muted)]">
              {filteredRows.length === 0
                ? "0 shown"
                : `${((mismatchPage - 1) * MISMATCH_PAGE_SIZE) + 1}-${Math.min(mismatchPage * MISMATCH_PAGE_SIZE, filteredRows.length)} of ${filteredRows.length}`}
            </span>
          </div>
        </div>
        <p className="border-b border-[var(--border)] px-4 py-2 text-xs text-[var(--muted)]">
          Owner support uses observed logins over the last 30 days. Device match measures asset identity. Review both before changing ownership.
        </p>
        <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border)] px-4 py-3 text-sm">
          <span>{rows.filter((row) => selected.has(row.id)).length} selected across all pages</span>
          <button type="button" className="btn-secondary" disabled={blocked} onClick={() => setSelected(new Set(filteredRows.map((row) => row.id)))}>Select all filtered ({filteredRows.length})</button>
          <button type="button" className="btn-secondary" disabled={blocked || !selected.size} onClick={() => setSelected(new Set())}>Clear selection</button>
          <button type="button" className="btn-secondary" disabled={blocked || !selected.size} onClick={() => void performOwnerActions(rows.filter((row) => selected.has(row.id)))}>Queue selected owner changes</button>
          {(["NO", "UNSURE", "DEFER"] as const).map((decision) => <button key={decision} type="button" className="btn-secondary" disabled={blocked || !selected.size}
            onClick={() => void performOwnerActions(rows.filter((row) => selected.has(row.id)), decision)}>
            {decision === "NO" ? "No" : decision === "UNSURE" ? "Unsure" : "Defer"} selected
          </button>)}
        </div>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[1380px]">
            <thead>
              <tr>
                <th className="table-header"><input type="checkbox" aria-label="Select owner mismatches on this page" disabled={blocked || !pagedRows.length}
                  checked={pagedRows.length > 0 && pagedRows.every((row) => selected.has(row.id))}
                  onChange={(event) => setSelected((previous) => { const next = new Set(previous); pagedRows.forEach((row) => { if (event.target.checked) next.add(row.id); else next.delete(row.id); }); return next; })} /></th>
                <th className="table-header">Asset</th>
                <th className="table-header">Serial</th>
                <th className="table-header">Reftab owner</th>
                <th className="table-header">NinjaOne owner</th>
                <th className="table-header">NinjaOne device</th>
                <th className="table-header">Device match</th>
                <th className="table-header">Owner support</th>
                <th className="table-header">Last contact</th>
                <th className="table-header">Action</th>
              </tr>
            </thead>
            <tbody>
              {pagedRows.map((row) => (
                <tr key={row.id} className="border-b border-[var(--border)] transition hover:bg-[var(--table-header-bg)]/50">
                  <td className="table-cell"><input type="checkbox" aria-label={`Select ${row.assetTag}`} checked={selected.has(row.id)} disabled={blocked} onChange={() => toggleSelection(row.id)} /></td>
                  <td className="table-cell">
                    <div className="font-medium text-[var(--text)]">{row.assetTag}</div>
                    <div className="text-xs text-[var(--muted)]">{row.title ?? row.model ?? row.category ?? "-"}</div>
                  </td>
                  <td className="table-cell text-[var(--text-secondary)]">{row.serial ?? "-"}</td>
                  <td className="table-cell">
                    <div className="font-medium text-[var(--text)]">{ownerLabel(row.reftabOwner, row.reftabOwnerEmployeeId)}</div>
                    <div className="text-xs text-[var(--muted)]">{row.reftabOwner?.email ?? "No active directory match"}</div>
                  </td>
                  <td className="table-cell">
                    <div className="font-medium text-[var(--text)]">{ownerLabel(row.ninjaOwner, row.ninjaOwner.employeeId)}</div>
                    <div className="text-xs text-[var(--muted)]">{row.ninjaOwner.email}</div>
                  </td>
                  <td className="table-cell">
                    <div className="font-medium text-[var(--text)]">{deviceLabel(row)}</div>
                    <div className="text-xs text-[var(--muted)]">{row.ninjaOwnerRaw}</div>
                  </td>
                  <td className="table-cell">
                    <span className="inline-flex items-center rounded-full bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-700">
                      {row.matchReason} · {row.confidence}%
                    </span>
                  </td>
                  <td className="table-cell align-top"><OwnerEvidence evidence={row.ownerEvidence} /></td>
                  <td className="table-cell text-[var(--text-secondary)]">{formatContactTimestamp(row.ninjaDevice.lastContact ?? row.ninjaDevice.lastUpdate, "-")}</td>
                  <td className="table-cell">
                    <div className="flex flex-wrap gap-1">
                      <button
                        type="button"
                        onClick={() => approve(row)}
                        disabled={blocked}
                        className="rounded-lg bg-emerald-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
                        title="Yes, assign this asset to the suggested person"
                      >
                        {approvingId === row.id ? "Saving..." : "Queue owner change"}
                      </button>
                      <button
                        type="button"
                        onClick={() => recordDecision(row, "NO")}
                        disabled={blocked}
                        className="rounded-lg bg-red-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-red-700 disabled:opacity-50"
                        title="No, create an IT correction request"
                      >
                        No
                      </button>
                      <button
                        type="button"
                        onClick={() => recordDecision(row, "UNSURE")}
                        disabled={blocked}
                        className="rounded-lg border border-[var(--border)] px-2.5 py-1.5 text-xs font-medium text-[var(--text)] disabled:opacity-50"
                      >
                        Unsure
                      </button>
                      <button
                        type="button"
                        onClick={() => recordDecision(row, "DEFER")}
                        disabled={blocked}
                        className="rounded-lg border border-[var(--border)] px-2.5 py-1.5 text-xs font-medium text-[var(--muted)] disabled:opacity-50"
                        title={`Hide this review for ${deferHours} hour(s)`}
                      >
                        Defer
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {filteredRows.length > MISMATCH_PAGE_SIZE && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border)] px-4 py-3">
            <span className="text-sm text-[var(--muted)]">Page {mismatchPage} of {mismatchPageCount}</span>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setMismatchPage((page) => Math.max(1, page - 1))}
                disabled={mismatchPage === 1}
                className="rounded-lg border border-[var(--border)] px-3 py-2 text-sm font-medium text-[var(--text)] hover:bg-[var(--table-header-bg)] disabled:opacity-50"
              >
                Previous
              </button>
              <button
                type="button"
                onClick={() => setMismatchPage((page) => Math.min(mismatchPageCount, page + 1))}
                disabled={mismatchPage === mismatchPageCount}
                className="rounded-lg border border-[var(--border)] px-3 py-2 text-sm font-medium text-[var(--text)] hover:bg-[var(--table-header-bg)] disabled:opacity-50"
              >
                Next
              </button>
            </div>
          </div>
        )}
        {filteredRows.length === 0 && (
          <p className="py-12 text-center text-[var(--muted)]">No owner mismatches found.</p>
        )}
      </section>

      <section className="overflow-hidden rounded-lg border border-[var(--border)] bg-white shadow-sm">
        <div className="border-b border-[var(--border)] bg-[var(--table-header-bg)] px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold uppercase tracking-wide text-[var(--muted)]">In NinjaOne, missing from Reftab</h2>
            <div className="flex flex-wrap items-center gap-3">
              <label className="flex items-center gap-2 text-sm">
                Show
                <select value={missingFilter} disabled={blocked} onChange={(event) => setMissingFilter(event.target.value)}>
                  <option value="all">All missing devices</option>
                  <option value="assigned">Queue import available</option>
                  <option value="shared">Shared PC available</option>
                </select>
              </label>
              <span className="text-sm text-[var(--muted)]">{filteredMissingRows.length} of {missingReftabRows.length} shown</span>
              <SelectedDeviceImport rows={selectedVisibleMissingRows}
                disabled={blocked} onImported={missingAssetImported} onAttempt={refreshAudit} onBusyChange={setHouseImportBusy}
                acquire={acquireAction} release={releaseAction} onResult={reportResult} />
              <SelectedDeviceImport shared rows={selectedVisibleMissingRows}
                disabled={blocked} onImported={missingAssetImported} onAttempt={refreshAudit} onBusyChange={setHouseImportBusy}
                acquire={acquireAction} release={releaseAction} onResult={reportResult} />
              <BatchDecommission rows={selectedVisibleMissingRows}
                disabled={blocked} acquire={acquireAction} release={releaseAction}
                onBusyChange={setHouseImportBusy} onReserved={reserveDecommissions}
                onAttempt={refreshAudit} onResult={reportResult} />
              <span className="text-sm">{selectedVisibleMissingRows.length} selected</span>
              <button type="button" className="btn-secondary" disabled={blocked || !selectedMissing.size} onClick={() => setSelectedMissing(new Set())}>Clear selection</button>
            </div>
          </div>
        </div>
        <p className="border-b border-[var(--border)] px-4 py-2 text-xs text-[var(--muted)]">
          House imports appear in Automated Reconciliation. Devices without an owner signal appear in No Owner Signal. Saving a decommission decision moves the device to Actions &amp; Audit and removes it from this count. Devices decommissioned directly in Reftab or NinjaOne drop off after inventory sync.
        </p>
        <p className="border-b border-[var(--border)] px-4 py-2 text-xs text-[var(--muted)]">
          Devices confirmed offline for at least six months can be created as Decommissioned in Reftab, then reviewed before optional NinjaOne removal.
        </p>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[980px]">
            <thead>
              <tr>
                <th className="table-header"><input type="checkbox" aria-label="Select eligible filtered missing devices" disabled={blocked}
                  checked={selectableMissingRows.length > 0 && selectableMissingRows.every((row) => selectedMissing.has(row.id))}
                  onChange={(event) => {
                    const checked = event.target.checked;
                    setSelectedMissing((previous) => {
                      const next = new Set(previous);
                      for (const row of selectableMissingRows) {
                        if (checked) next.add(row.id); else next.delete(row.id);
                      }
                      return next;
                    });
                  }} /></th>
                <th className="table-header">Asset</th>
                <th className="table-header">Serial</th>
                <th className="table-header">NinjaOne owner</th>
                <th className="table-header">NinjaOne device</th>
                <th className="table-header">Identity</th>
                <th className="table-header">Last contact</th>
                <th className="table-header">Action</th>
              </tr>
            </thead>
            <tbody>
              {filteredMissingRows.map((row) => (
                <tr key={row.id} className="border-b border-[var(--border)] transition hover:bg-[var(--table-header-bg)]/50">
                  <td className="table-cell"><input type="checkbox" aria-label={`Select missing asset ${row.assetTag}`} checked={selectedMissing.has(row.id)} disabled={blocked || (!row.recipient && !row.canDecommission && !row.shared)} onChange={() => toggleSelection(row.id, true)} /></td>
                  <td className="table-cell">
                    <div className="font-medium text-[var(--text)]">{row.assetTag}</div>
                    <div className="text-xs text-[var(--muted)]">{row.title ?? row.model ?? "-"}</div>
                  </td>
                  <td className="table-cell text-[var(--text-secondary)]">{row.serial ?? "-"}</td>
                  <td className="table-cell">
                    <div className="font-medium text-[var(--text)]">{row.ninjaOwner ? ownerLabel(row.ninjaOwner, row.ninjaOwner.employeeId) : ownerStatusLabel(row.ownerStatus)}</div>
                    <div className="text-xs text-[var(--muted)]">{row.ninjaOwner?.email ?? row.ninjaOwnerRaw ?? "-"}</div>
                    {row.recipient?.email === HOUSE_REFTAB_EMAIL && (
                      <div className="mt-1 text-xs font-medium text-sky-700">Loan to {HOUSE_REFTAB_EMAIL}</div>
                    )}
                  </td>
                  <td className="table-cell">
                    <div className="font-medium text-[var(--text)]">{deviceLabel(row)}</div>
                    <div className="text-xs text-[var(--muted)]">{row.ninjaOwnerRaw}</div>
                  </td>
                  <td className="table-cell">
                    <span className="inline-flex items-center rounded-full bg-sky-50 px-2.5 py-0.5 text-xs font-medium text-sky-700">
                      {row.identityReason}
                    </span>
                  </td>
                  <td className="table-cell text-[var(--text-secondary)]">
                    {formatContactTimestamp(row.ninjaDevice.lastContact, "-")}
                    {row.canDecommission && <div className="text-xs font-medium text-amber-800">Offline at least 6 months</div>}
                  </td>
                  <td className="table-cell">
                    <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => addMissing(row, "add-missing-asset")}
                      disabled={blocked || !row.recipient}
                      className="rounded-lg bg-[var(--accent)] px-3 py-2 text-sm font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
                      title={row.recipient ? `Create and loan to ${row.recipient.email}` : ownerStatusLabel(row.ownerStatus)}
                    >
                      Queue import
                    </button>
                    {row.shared && <button type="button" className="btn-secondary" disabled={blocked}
                      title="Create an unassigned Shared PC in Reftab"
                      onClick={() => addMissing(row, "import-shared-pc")}>Shared PC</button>}
                    {canImportUnassigned(row, "import-unassigned") && <button type="button" className="btn-secondary" disabled={blocked}
                      onClick={() => addMissing(row, "import-unassigned")}>Import Unassigned</button>}
                    {row.canDecommission && <button type="button"
                      disabled={blocked} onClick={() => setDecommissionCandidate(row)}
                      className="rounded-lg border border-red-200 px-3 py-2 text-sm font-medium text-red-700 hover:bg-red-50 disabled:opacity-50">
                      Decommission
                    </button>}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {filteredMissingRows.length === 0 && (
          <p className="py-12 text-center text-[var(--muted)]">No NinjaOne-only equipment matches the current filters.</p>
        )}
      </section>

      <HardwareDecommissionPanel showList={false} candidate={decommissionCandidate} onDismiss={dismissDecommission}
        onReserved={reserveDecommissions} onAttempt={refreshAudit} refreshKey={auditRefresh} disabled={busy} />
      <a href="/admin/reconciliation-actions" className="text-[var(--accent)] underline">View saved actions, retries, and audit history in Actions &amp; Audit</a>

      {categoryModalRow && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div role="dialog" aria-modal="true" aria-labelledby="reftab-category-title"
            className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-lg bg-white shadow-xl">
            <div className="border-b border-[var(--border)] px-5 py-4">
              <h2 id="reftab-category-title" className="text-lg font-semibold text-[var(--text)]">Select Reftab Category</h2>
              <p className="mt-1 text-sm text-[var(--muted)]">
                {categoryModalRow.assetTag} needs a category before it can be created in Reftab.
              </p>
            </div>
            <div className="space-y-4 px-5 py-4">
              <div>
                <label htmlFor="reftab-category" className="mb-2 block text-sm font-medium text-[var(--text)]">Category</label>
                <select
                  id="reftab-category"
                  value={selectedCategoryId}
                  onChange={(event) => setSelectedCategoryId(event.target.value)}
                  disabled={categoryLoading || categories.length === 0 || approvingId === categoryModalRow.id}
                  className="w-full rounded-lg border border-[var(--border)] bg-white px-3 py-2 text-sm text-[var(--text)]"
                >
                  {categories.map((category) => (
                    <option key={category.categoryId} value={category.categoryId}>
                      {category.name}
                    </option>
                  ))}
                </select>
              </div>
              {categoryLoading && <p className="text-sm text-[var(--muted)]">Loading Reftab categories...</p>}
              {!categoryLoading && categories.length === 0 && (
                <p className="text-sm text-red-700">No Reftab categories were returned.</p>
              )}
              {categoryError && (
                <div role="alert" className="whitespace-pre-wrap break-words rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
                  {categoryError}
                </div>
              )}
            </div>
            <div className="flex justify-end gap-3 border-t border-[var(--border)] px-5 py-4">
              <button
                type="button"
                onClick={() => {
                  setCategoryImport(null);
                  setSelectedCategoryId("");
                  setCategoryError(null);
                }}
                disabled={approvingId === categoryModalRow.id}
                className="rounded-lg border border-[var(--border)] px-3 py-2 text-sm font-medium text-[var(--text)] hover:bg-[var(--table-header-bg)] disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={submitCategoryModal}
                disabled={categoryLoading || !selectedCategoryId || approvingId === categoryModalRow.id}
                className="rounded-lg bg-[var(--accent)] px-3 py-2 text-sm font-medium text-white hover:bg-[var(--accent-hover)] disabled:opacity-50"
              >
                {approvingId === categoryModalRow.id ? "Saving..." : categoryImport?.action === "import-unassigned" ? "Import Unassigned" : categoryImport?.action === "import-shared-pc" ? "Queue Shared PC" : "Queue import"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function SummaryPill({ label, value }: { label: string; value: number }) {
  return (
    <div className="rounded-lg border border-[var(--border)] bg-white px-4 py-3 shadow-sm">
      <div className="text-xs font-medium uppercase tracking-wide text-[var(--muted)]">{label}</div>
      <div className="mt-1 text-xl font-semibold text-[var(--text)]">{value.toLocaleString()}</div>
    </div>
  );
}
