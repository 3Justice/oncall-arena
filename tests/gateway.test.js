import test from "node:test";
import assert from "node:assert/strict";
import { SCENARIOS } from "../src/demo/scenarios.js";
import { createTestApp } from "./helpers.js";

const L2_ALERT = {
  source: "prometheus",
  service: "checkout-api",
  alertname: "CheckoutClientErrorRate",
  severity: "medium",
  message: "checkout-api 4xx rate elevated to 3.2% over 5m.",
  labels: { env: "prod", team: "checkout", category: "errors" }
};

test("routes alerts through L1, L2, and L3 with the expected execution shape", async () => {
  const { app, cleanup } = await createTestApp();
  try {
    app.demoState.set("synthetic-noise");
    const l1 = await app.gateway.ingestAlert(SCENARIOS["synthetic-noise"].alert, {
      scenarioId: "synthetic-noise",
      waitForDeep: true
    });
    assert.equal(l1.tier, "L1");
    assert.equal(l1.created, true);
    const l1Incident = app.incidents.get(l1.incidentId);
    assert.equal(l1Incident.status, "completed");
    assert.equal(l1Incident.deepReport, null);
    assert.equal(l1Incident.trace.filter((step) => step.kind === "tool").length, 0);
    assert.ok(l1Incident.evaluation.overall >= 0.9);

    app.demoState.clear();
    const l2 = await app.gateway.ingestAlert(
      { ...L2_ALERT, externalId: "l2-1" },
      { waitForDeep: true }
    );
    assert.equal(l2.tier, "L2");
    const l2Incident = app.incidents.get(l2.incidentId);
    assert.equal(l2Incident.status, "completed");
    assert.ok(l2Incident.fastSummary);
    assert.equal(l2Incident.deepReport, null);
    assert.equal(l2Incident.trace.filter((step) => step.kind === "tool").length, 0);
    assert.ok(l2Incident.evaluation.overall >= 0.8);

    app.demoState.set("slow-query");
    const l3 = await app.gateway.ingestAlert(SCENARIOS["slow-query"].alert, {
      scenarioId: "slow-query",
      waitForDeep: true
    });
    assert.equal(l3.tier, "L3");
    const l3Incident = app.incidents.get(l3.incidentId);
    assert.match(l3Incident.rootCause, /mysql-orders/);
    assert.ok(l3Incident.trace.some((step) => step.kind === "tool"));
    assert.ok(l3Incident.evidence.some((item) => item.usedInFinal));
    assert.ok(l3Incident.evaluation);
    assert.ok(l3Incident.datasetCase);
  } finally {
    await cleanup();
  }
});

test("deduplicates a 50-alert burst into one incident and one deep investigation", async () => {
  const { app, cleanup } = await createTestApp();
  try {
    app.demoState.set("slow-query");
    const base = SCENARIOS["slow-query"].alert;
    const alerts = Array.from({ length: 50 }, (_, index) => ({
      ...base,
      labels: { ...base.labels },
      externalId: `burst-${index}`
    }));
    const summary = await app.gateway.ingestMany(alerts, {
      scenarioId: "slow-query",
      waitForDeep: false
    });
    await app.queue.waitForIdle();

    assert.equal(summary.accepted, 50);
    assert.equal(summary.created, 1);
    assert.equal(summary.deduplicated, 49);
    assert.equal(summary.incidentIds.length, 1);
    assert.equal(summary.tiers.L3, 1);

    const incident = app.incidents.get(summary.incidentIds[0]);
    assert.equal(incident.alertCount, 50);
    assert.equal(incident.duplicateCount, 49);
    assert.equal(incident.tier, "L3");
    assert.equal(incident.status, "completed");
    const toolSteps = incident.trace.filter((step) => step.kind === "tool");
    assert.ok(toolSteps.length > 0 && toolSteps.length < 20);
    assert.equal(app.incidents.list().total, 1);
  } finally {
    await cleanup();
  }
});

test("merges same-family alerts and escalates critical signals in the existing incident", async () => {
  const { app, cleanup } = await createTestApp();
  try {
    const first = await app.gateway.ingestAlert(
      { ...L2_ALERT, externalId: "merge-1" },
      { waitForDeep: true }
    );
    assert.equal(first.created, true);
    assert.equal(first.tier, "L2");

    const second = await app.gateway.ingestAlert(
      {
        ...L2_ALERT,
        externalId: "merge-2",
        alertname: "CheckoutClientErrorsStillOpen",
        message: "checkout-api client errors remain elevated."
      },
      { waitForDeep: true }
    );
    assert.equal(second.created, false);
    assert.equal(second.merged, true);
    assert.equal(second.incidentId, first.incidentId);

    app.demoState.set("slow-query");
    const third = await app.gateway.ingestAlert(
      {
        source: "prometheus",
        service: "checkout-api",
        alertname: "CheckoutClientErrorsCritical",
        severity: "critical",
        message: "checkout-api critical 5xx error rate during checkout outage.",
        labels: { env: "prod", team: "checkout", category: "errors" }
      },
      { waitForDeep: true }
    );
    assert.equal(third.created, false);
    assert.equal(third.merged, true);
    assert.equal(third.escalated, true);
    assert.equal(third.incidentId, first.incidentId);
    assert.equal(third.tier, "L3");
    assert.equal(app.incidents.list().total, 1);

    const incident = app.incidents.get(first.incidentId);
    assert.equal(incident.tier, "L3");
    assert.equal(incident.severity, "critical");
    assert.equal(incident.alertCount, 3);
    assert.equal(incident.mergedCount, 2);
    assert.equal(incident.status, "completed");
  } finally {
    await cleanup();
  }
});

test("applies queue backpressure by downgrading a critical alert to L2", async () => {
  const { app, cleanup } = await createTestApp();
  try {
    app.db.setSetting("deepConcurrency", 1);
    app.db.setSetting("maxDeepQueue", 0);
    app.demoState.set("slow-query");
    const result = await app.gateway.ingestAlert(SCENARIOS["slow-query"].alert, {
      scenarioId: "slow-query",
      waitForDeep: true
    });
    assert.equal(result.tier, "L2");
    assert.equal(result.action, "fast");
    const incident = app.incidents.get(result.incidentId);
    assert.equal(incident.deepReport, null);
    assert.equal(incident.trace.filter((step) => step.kind === "tool").length, 0);
  } finally {
    await cleanup();
  }
});
