import { parseContactTimestamp } from "./date-time";

export const DECOMMISSION_REASON = "This device has been offline for at least 6 months";
export const REFTAB_DECOMMISSIONED_IDENTIFIERS = "inventory:reftab:decommissioned-identifiers";

export function isDecommissioned(status?: string | null) {
  return status?.trim().toLowerCase() === "decommissioned";
}

export function offlineOverOneYear(lastContact: Date, now = new Date()) {
  const cutoff = new Date(now);
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 1);
  return lastContact < cutoff;
}

export function decommissionEligibility(
  device: { offline: boolean | null | undefined; lastContact: string | null | undefined },
  now = new Date(),
): { eligible: boolean; reason: string; lastContact: Date | null } {
  const lastContact = parseContactTimestamp(device.lastContact);
  if (device.offline !== true) return { eligible: false, reason: "Device must be confirmed offline in NinjaOne.", lastContact };
  if (!lastContact || lastContact.getTime() <= 0 || lastContact > now) {
    return { eligible: false, reason: "A valid NinjaOne last-contact date is required.", lastContact: null };
  }
  // Clamp the anniversary to the last day of its month (e.g. August 31 → February 28).
  const eligibleAt = new Date(lastContact);
  eligibleAt.setUTCMonth(eligibleAt.getUTCMonth() + 7, 0);
  eligibleAt.setUTCDate(Math.min(lastContact.getUTCDate(), eligibleAt.getUTCDate()));
  const eligible = now >= eligibleAt;
  return {
    eligible,
    reason: eligible ? DECOMMISSION_REASON : "Device has been online within the last 6 months.",
    lastContact,
  };
}

export function decommissionAssetNotes(input: {
  id: string; ninjaDeviceId: string; lastContact: Date; at: Date;
  actorName: string; actorEmployeeId: string; actorEmail: string | null;
}): string {
  return [
    `Decommissioned from Inventory Returns on ${input.at.toISOString()} (UTC) by ${input.actorName} (${input.actorEmployeeId}${input.actorEmail ? `; ${input.actorEmail}` : ""}).`,
    DECOMMISSION_REASON,
    `NinjaOne device: ${input.ninjaDeviceId}. Last online: ${input.lastContact.toISOString()}.`,
    `Decommission reference: ${input.id}`,
  ].join("\n");
}
