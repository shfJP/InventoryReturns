export const reconciliationJobLabels: Record<string, string> = {
  QUEUED: "Decision saved · queued", RUNNING: "In progress", FAILED: "Attempt failed · requeued",
  REVIEW_REQUIRED: "Awaiting verification", BLOCKED: "Approval needs review", SUCCEEDED: "Completed", CANCELLED: "Returned to review",
};
