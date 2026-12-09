import assert from "node:assert/strict";
import { test } from "node:test";
import { DECOMMISSION_REASON, decommissionAssetNotes, decommissionEligibility } from "./decommission-policy";

const now = new Date("2026-11-11T17:20:30.000Z");
test("decommission eligibility uses an inclusive six-calendar-month boundary and actual last contact", () => {
  for (const lastContact of [
    "2026-05-11T17:20:30.000Z",
    String(Date.parse("2026-05-11T17:20:30.000Z")),
    String(Date.parse("2026-05-11T17:20:30.000Z") / 1000),
  ]) {
    assert.equal(decommissionEligibility({ offline: true, lastContact }, now).eligible, true);
  }
  for (const lastContact of [
    "2026-05-11T17:20:30.001Z", "2026-06-01T00:00:00Z", "2027-01-01T00:00:00Z",
    null, undefined, "", "   ", "not a date", "0", "-1", "Infinity",
  ]) {
    assert.equal(decommissionEligibility({ offline: true, lastContact }, now).eligible, false, String(lastContact));
  }
  for (const offline of [false, null, undefined]) {
    assert.equal(decommissionEligibility({ offline, lastContact: "2024-01-01T00:00:00Z" }, now).eligible, false);
  }
  assert.equal(decommissionEligibility({ offline: true, lastContact: null, ...{ lastUpdate: "2024-01-01" } }, now).eligible, false);
});

test("the six-month anniversary clamps August 31 to February's last day at the same UTC time", () => {
  const device = { offline: true, lastContact: "2025-08-31T17:20:30.000Z" };
  assert.equal(decommissionEligibility(device, new Date("2026-02-28T17:20:29.999Z")).eligible, false);
  assert.equal(decommissionEligibility(device, new Date("2026-02-28T17:20:30.000Z")).eligible, true);
});

test("decommission notes contain the server time, authenticated actor and exact inactivity reason", () => {
  const notes = decommissionAssetNotes({
    id: "workflow-123", ninjaDeviceId: "123", at: now, lastContact: new Date("2024-11-01T12:00:00Z"),
    actorName: "IT Reviewer", actorEmployeeId: "IT123", actorEmail: "it@example.test",
  });
  assert.match(notes, /2026-11-11T17:20:30.000Z \(UTC\) by IT Reviewer \(IT123; it@example.test\)/);
  assert.ok(notes.split("\n").includes(DECOMMISSION_REASON));
  assert.match(notes, /NinjaOne device: 123. Last online: 2024-11-01T12:00:00.000Z/);
  assert.match(notes, /Decommission reference: workflow-123/);
});
