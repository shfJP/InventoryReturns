import type { MissingReftabAssetRow } from "./owner-reconciliation";
import { decommissionEligibility } from "./decommission-policy";
import { isHouseNinjaLogin, type UnassignedImportAction } from "./missing-reftab-policy";

type ComputerNames = {
  displayName?: string | null;
  systemName: string | null;
  netbiosName: string | null;
  dnsName: string | null;
};

function hostname(device: ComputerNames): string {
  // Use the computer hostname, not a freely editable display/asset title.
  const name = [device.systemName, device.netbiosName, device.dnsName]
    .find((name) => name?.trim())?.trim().split(".")[0] ?? "";
  return name.toLowerCase();
}

export function isAutomaticOwnerLaptop(device: ComputerNames): boolean {
  return hostname(device).endsWith("-lt");
}

export const offlineDecommissionActorId = "system:offline-device-decommission";
export class DecommissionEligibilityChanged extends Error {}

export function decommissionCategory(device: ComputerNames) {
  // Prefer a classified computer name over a display label. Accept a display
  // name as a fallback only when it looks like a hostname.
  const display = device.displayName?.trim();
  for (const candidate of [device.systemName, device.netbiosName, device.dnsName,
    display && /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/i.test(display) ? display : null]) {
    const name = candidate?.trim().toLowerCase().split(".")[0];
    if (name?.includes("-lt")) return "Laptop";
    if (name?.includes("pc") || name?.includes("-dt")) return "Desktop";
  }
  return null;
}

export function historicalBorrower(row: MissingReftabAssetRow) {
  return (row.ownerStatus === "active" || row.ownerStatus === "inactive") && row.ninjaOwner?.email.trim()
    ? row.ninjaOwner : null;
}

export function automaticDecommissionCategory(row: MissingReftabAssetRow) {
  if (isHouseNinjaLogin(row.ninjaOwnerRaw) || isHouseNinjaLogin(row.lastKnownLogin) ||
      row.lastLoginConflictsWithOwner || !decommissionEligibility(row.ninjaDevice).eligible) return null;
  const category = decommissionCategory(row.ninjaDevice);
  return row.ownerStatus === "unresolved" || historicalBorrower(row) ? category : null;
}

export function canImportSharedPc(row: MissingReftabAssetRow) {
  return (row.ownerStatus === "active" || row.ownerStatus === "unresolved") &&
    !isHouseNinjaLogin(row.ninjaOwnerRaw) && !isHouseNinjaLogin(row.lastKnownLogin) && !automaticDecommissionCategory(row);
}

export function canImportUnassigned(row: MissingReftabAssetRow, action: UnassignedImportAction) {
  if (action === "import-shared-pc") return canImportSharedPc(row);
  return row.ownerStatus === "inactive" && !isHouseNinjaLogin(row.ninjaOwnerRaw) &&
    !isHouseNinjaLogin(row.lastKnownLogin) && !decommissionEligibility(row.ninjaDevice).eligible;
}
