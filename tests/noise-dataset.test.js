import test from "node:test";
import assert from "node:assert/strict";
import { DemoBootstrap } from "../src/services/demo-bootstrap.js";
import { createTestApp } from "./helpers.js";

const REPEATING_NOISE = {
  source: "scheduler",
  service: "edge-gateway",
  alertname: "NightlyHeartbeatJitter",
  severity: "low",
  message: "scheduled nightly maintenance heartbeat warning",
  labels: { env: "staging", team: "platform", scheduled: "02:00", category: "noise" }
};

const L2_ALERT = {
  source: "prometheus",
  service: "checkout-api",
  alertname: "CheckoutClientErrorRate",
  severity: "medium",
  message: "checkout-api 4xx rate elevated to 3.2% over 5m.",
  labels: { env: "prod", team: "checkout", category: "errors" }
};

test("detects recurring daily noise, preserves acknowledgement, and suppresses the fresh alert locally", async () => {
  const { app, cleanup } = await createTestApp();
  try {
    const bootstrap = new DemoBootstrap({
      db: app.db,
      gateway: app.gateway,
      noise: app.noise,
      demoState: app.demoState
    });
    assert.equal(bootstrap.insertHistoricalNoise([REPEATING_NOISE]), 7);

    const findings = app.noise.scan();
    assert.equal(findings.length, 1);
    const finding = findings[0];
    assert.equal(finding.patternType, "daily_recurring");
    assert.equal(finding.recommendation, "template_only");
    assert.ok(finding.daysSeen >= 5);
    assert.ok(finding.occurrences >= 6);

    const acknowledged = app.noise.setStatus(finding.id, "acknowledged");
    assert.equal(acknowledged.status, "acknowledged");
    assert.equal(app.noise.scan().find((item) => item.id === finding.id).status, "acknowledged");

    const result = await app.gateway.ingestAlert(
      { ...REPEATING_NOISE, externalId: "fresh-noise-1" },
      { waitForDeep: true }
    );
    assert.equal(result.tier, "L1");
    const incident = app.incidents.get(result.incidentId);
    assert.equal(incident.resolutionStatus, "noise");
    assert.equal(incident.trace.filter((step) => step.kind === "tool").length, 0);

    const dismissed = app.noise.setStatus(finding.id, "dismissed");
    assert.equal(dismissed.status, "dismissed");
    assert.equal(app.noise.list().some((item) => item.id === finding.id), false);
  } finally {
    await cleanup();
  }
});

test("feeds human feedback into train/quarantine splits and exports valid JSONL", async () => {
  const { app, cleanup } = await createTestApp();
  try {
    const result = await app.gateway.ingestAlert(
      { ...L2_ALERT, externalId: "dataset-1" },
      { waitForDeep: true }
    );
    const incident = app.incidents.get(result.incidentId);
    assert.ok(incident.datasetCase);
    const caseId = incident.datasetCase.id;

    const rejected = app.dataset.submitFeedback(result.incidentId, {
      verdict: "incorrect",
      expectedRootCause: "人工复核：下游错误率突增",
      notes: "缺少下游指标证据"
    });
    assert.equal(rejected.verdict, "incorrect");
    assert.equal(rejected.split, "quarantine");
    assert.equal(rejected.expected.root_cause, "人工复核：下游错误率突增");
    assert.equal(rejected.expected.source, "human_feedback");

    const negativeLines = app.dataset.exportJsonl({ verdict: "incorrect" }).split("\n");
    assert.equal(negativeLines.length, 1);
    const negativeRow = JSON.parse(negativeLines[0]);
    assert.equal(negativeRow.incident_id, result.incidentId);
    assert.equal(negativeRow.verdict, "incorrect");
    assert.equal(negativeRow.split, "quarantine");
    assert.ok(negativeRow.input.alert);
    assert.ok(negativeRow.actual.trace.length > 0);

    const accepted = app.dataset.update(caseId, { accepted: true, notes: "复核通过" });
    assert.equal(accepted.verdict, "correct");
    assert.equal(accepted.split, "train");
    assert.equal(app.dataset.stats().accuracy, 1);

    const positiveLine = app.dataset.exportJsonl({ verdict: "correct" }).trim();
    assert.equal(JSON.parse(positiveLine).verdict, "correct");
  } finally {
    await cleanup();
  }
});
