import type { MissingReftabAssetRow } from "./owner-reconciliation";
import { decommissionEligibility } from "./decommission-policy";
import { isHouseNinjaLogin } from "./missing-reftab-policy";

type ComputerNames = {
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
  const name = hostname(device);
  if (name.includes("-lt")) return "Laptop";
  if (name.includes("pc") || name.includes("-dt")) return "Desktop";
  return null;
}

export function automaticDecommissionCategory(row: MissingReftabAssetRow) {
  if (row.ownerStatus !== "unresolved" || isHouseNinjaLogin(row.ninjaOwnerRaw) ||
      !decommissionEligibility(row.ninjaDevice).eligible) return null;
  return decommissionCategory(row.ninjaDevice);
}
