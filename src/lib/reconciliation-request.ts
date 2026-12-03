// The POST only enqueues a durable job. Subsequent GETs observe it without
// holding one HTTP request open through the external Reftab workflow.
const RECONCILIATION_REQUEST_TIMEOUT_MS = 30 * 60_000;

export async function readReconciliationResponse(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    const preview = text.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 240);
    throw new Error(`Server returned a non-JSON response (${res.status}). ${preview || "No response body."}`);
  }
}

export async function postReconciliationAction(body: Record<string, unknown>) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), RECONCILIATION_REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch("/api/admin/owner-reconciliation", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    let data: Record<string, unknown> = await readReconciliationResponse(res).catch((error) => {
      if (controller.signal.aborted || res.ok) throw error;
      return { error: error instanceof Error ? error.message : "Server returned a non-JSON response" };
    });
    if (res.status === 202 && typeof data.jobId === "string") {
      const jobId = data.jobId;
      while (true) {
        await new Promise<void>((resolve, reject) => {
          const abort = () => { clearTimeout(timer); reject(new Error("Status polling timed out")); };
          const timer = setTimeout(() => {
            controller.signal.removeEventListener("abort", abort);
            resolve();
          }, 2_000);
          controller.signal.addEventListener("abort", abort, { once: true });
          if (controller.signal.aborted) abort();
        });
        const status = await fetch(`/api/admin/owner-reconciliation?job=${encodeURIComponent(jobId)}`, {
          cache: "no-store", signal: controller.signal,
        });
        data = await readReconciliationResponse(status);
        if (!status.ok) throw new Error(typeof data.error === "string" ? data.error : `Could not check job ${jobId}`);
        if (data.status === "SUCCEEDED") {
          return { res: Response.json(data.result), data: data.result as Record<string, unknown> };
        }
        if (data.status === "FAILED" || data.status === "REVIEW_REQUIRED") {
          return { res: Response.json(data, { status: 500 }), data };
        }
      }
    }
    return { res, data };
  } catch (error) {
    const detail = controller.signal.aborted
      ? "Reftab action is still unconfirmed after waiting thirty minutes."
      : error instanceof Error ? error.message : "The Reftab response could not be received.";
    // Never retry a write automatically: disconnecting does not stop the server.
    throw new Error(`${detail} The server may still complete the action. Check recent background actions and the reconciliation audit history, then check Reftab before retrying.`);
  } finally {
    clearTimeout(timeout);
  }
}

// Reservations can match one identity after an inventory correction. Only an
// exact job acknowledges this submission. A workflow alone reserves the row.
export async function savedReviewReservation(assetTag: string, ninjaDeviceId: string, signal = AbortSignal.timeout(10_000)) {
  const params = new URLSearchParams({ jobForAsset: "1", assetTag, ninjaDeviceId });
  const res = await fetch(`/api/admin/owner-reconciliation?${params}`, { cache: "no-store", signal });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("Could not check Actions & Audit.");
  const saved = await readReconciliationResponse(res);
  if (saved.reserved !== true || (!saved.workflowId && !saved.jobId)) throw new Error("Invalid saved action response.");
  return saved;
}

export function reservationMessage(assetTag: string, saved: Record<string, unknown>) {
  const kind = saved.workflowId ? "a saved decommission" : "a saved action";
  return `${assetTag} already has ${kind} (${saved.status}). Follow it in Actions & Audit.`;
}

// Return as soon as the server has durably saved the decision.
export async function enqueueReconciliationAction(body: Record<string, unknown>): Promise<{ res: Response; data: Record<string, unknown> }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30_000);
  let response: { res: Response; data: Record<string, unknown> } | undefined;
  let detail = "Could not confirm the saved decision.";
  try {
    const res = await fetch("/api/admin/owner-reconciliation", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body), signal: controller.signal,
    });
    const data = await readReconciliationResponse(res);
    if (res.status === 202 && typeof data.jobId !== "string") throw new Error("Missing saved action reference.");
    response = { res, data };
    if (res.status !== 409 && res.status < 500) return response;
  } catch (error) {
    if (controller.signal.aborted || (error instanceof Error && error.name === "AbortError")) {
      detail = "The request ended before the server confirmed the decision.";
    } else if (error instanceof Error) detail = error.message;
  } finally { clearTimeout(timeout); }

  // A conflict or disconnect may follow a durable save. Only read back state.
  const { assetTag, ninjaDeviceId } = body;
  if (typeof assetTag === "string" && typeof ninjaDeviceId === "string" && body.action !== "record-decision") {
    const saved = await savedReviewReservation(assetTag, ninjaDeviceId).catch(() => null);
    if (saved) {
      if (typeof saved.jobId === "string" && saved.assetTag === assetTag && saved.ninjaDeviceId === ninjaDeviceId &&
          saved.action === body.action && (saved.categoryId ?? null) === (body.categoryId ?? null) &&
          (!body.ownerEmail || saved.recipientEmail === body.ownerEmail)) {
        return { res: Response.json(saved, { status: 202 }), data: saved };
      }
      const data = { ...saved, error: reservationMessage(assetTag, saved) };
      return { res: Response.json(data, { status: 409 }), data };
    }
  }
  if (response) return response;
  throw new Error(`${detail} Check Actions & Audit before resubmitting; the decision may already be saved.`);
}
