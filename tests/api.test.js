import test from "node:test";
import assert from "node:assert/strict";
import { createHttpServer } from "../src/http/http-server.js";
import { createTestApp } from "./helpers.js";

test("serves the workbench and completes the main API workflow", async () => {
  const { app, cleanup } = await createTestApp();
  let server;
  try {
    server = createHttpServer(app);
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    const request = async (pathname, options = {}) => {
      const response = await fetch(`${base}${pathname}`, {
        ...options,
        headers: {
          ...(options.body ? { "Content-Type": "application/json" } : {}),
          ...(options.headers ?? {})
        }
      });
      const text = await response.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
      return { response, text, json };
    };

    const page = await request("/");
    assert.equal(page.response.status, 200);
    assert.match(page.text, /<title>OncallArena<\/title>/);
    const css = await request("/styles.css");
    assert.match(css.text, /-apple-system/);
    assert.match(css.text, /--bg:\s*#f5f5f7/);

    const health = await request("/api/health");
    assert.equal(health.response.status, 200);
    assert.equal(health.json.ok, true);

    const inject = await request("/api/demo/inject", {
      method: "POST",
      body: JSON.stringify({ preset: "bad-canary", waitForDeep: true })
    });
    assert.equal(inject.response.status, 202);
    assert.equal(inject.json.created, true);
    assert.equal(inject.json.tiers.L3, 1);
    const incidentId = inject.json.incidentIds[0];

    const incident = await request(`/api/incidents/${incidentId}`);
    assert.equal(incident.response.status, 200);
    assert.match(incident.json.rootCause, /v2\.18\.3/);
    assert.ok(incident.json.evidence.length > 0);
    assert.ok(incident.json.trace.length > 0);
    assert.ok(incident.json.evaluation.overall >= 0.72);
    assert.ok(incident.json.datasetCase);

    const overview = await request("/api/overview");
    assert.equal(overview.response.status, 200);
    assert.equal(overview.json.topology.nodes.length, 9);
    assert.ok(overview.json.kpis.totalIncidents >= 1);

    const settingsView = await request("/api/settings");
    assert.equal(settingsView.response.status, 200);
    assert.equal(settingsView.json.mcp.totalTools, 7);

    const burst = await request("/api/demo/inject", {
      method: "POST",
      body: JSON.stringify({ preset: "duplicate-burst", count: 12, waitForDeep: true })
    });
    assert.equal(burst.response.status, 202);
    assert.equal(burst.json.created, 1);
    assert.equal(burst.json.deduplicated, 11);

    const feedback = await request(`/api/incidents/${incidentId}/feedback`, {
      method: "POST",
      body: JSON.stringify({ verdict: "correct", notes: "API workflow check" })
    });
    assert.equal(feedback.response.status, 200);
    assert.equal(feedback.json.datasetCase.verdict, "correct");
    assert.equal(feedback.json.datasetCase.split, "train");

    const dataset = await request("/api/dataset/export");
    assert.equal(dataset.response.status, 200);
    assert.match(dataset.response.headers.get("content-type"), /ndjson/);
    const rows = dataset.text.trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(rows.length >= 2);
    assert.ok(rows.some((row) => row.incident_id === incidentId && row.verdict === "correct"));

    const emptyExperiments = await request("/api/experiments");
    assert.equal(emptyExperiments.response.status, 200);
    assert.equal(emptyExperiments.json.latest, null);

    const invalidExperiment = await request("/api/experiments/run", {
      method: "POST",
      body: JSON.stringify({ suite: "unknown-suite" })
    });
    assert.equal(invalidExperiment.response.status, 400);

    app.experiments.runner = async () => ({
      status: "passed",
      totalCases: 5,
      passedCases: 5,
      metrics: { passRate: 1, averageEval: 0.93, guardrailPassRate: 1, planCompletionRate: 1, averageToolCalls: 10.6, averageDurationMs: 120 },
      cases: [{ id: "slow-query", name: "慢查询", passed: true, toolCalls: 12, durationMs: 80, evaluation: { overall: 0.92 }, guardrails: { passed: true }, plan: { completed: true } }]
    });
    const experimentRun = await request("/api/experiments/run", {
      method: "POST",
      body: JSON.stringify({ suite: "core-5", providerMode: "rule" })
    });
    assert.equal(experimentRun.response.status, 201);
    assert.equal(experimentRun.json.run.status, "passed");
    assert.equal(experimentRun.json.run.passedCases, 5);

    const experiments = await request("/api/experiments");
    assert.equal(experiments.response.status, 200);
    assert.equal(experiments.json.runs.length, 1);
    assert.equal(experiments.json.latest.id, experimentRun.json.run.id);

    const singleExperiment = await request(`/api/experiments/${experimentRun.json.run.id}`);
    assert.equal(singleExperiment.response.status, 200);
    assert.equal(singleExperiment.json.run.cases.length, 1);

    const missingExperiment = await request("/api/experiments/exp_missing");
    assert.equal(missingExperiment.response.status, 404);

    const settings = await request("/api/settings", {
      method: "PATCH",
      body: JSON.stringify({
        settings: {
          deepConcurrency: 1,
          maxDeepQueue: 2,
          noiseAutoSuppress: true
        }
      })
    });
    assert.equal(settings.response.status, 200);
    assert.equal(settings.json.settings.deepConcurrency, 1);
    assert.equal(settings.json.settings.maxDeepQueue, 2);

    const invalidSettings = await request("/api/settings", {
      method: "PATCH",
      body: JSON.stringify({ settings: { providerMode: "unsupported" } })
    });
    assert.equal(invalidSettings.response.status, 400);

    const ingest = await request("/api/ingest/alerts", {
      method: "POST",
      body: JSON.stringify({
        alertname: "ManualHeartbeat",
        service: "edge-gateway",
        severity: "low",
        message: "manual API check",
        labels: { probe: "manual" }
      })
    });
    assert.equal(ingest.response.status, 202);
    assert.equal(ingest.json.result.accepted, true);

    const missing = await request("/api/incidents/not-found");
    assert.equal(missing.response.status, 404);
    assert.equal(missing.json.error.message, "Incident not found");
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await cleanup();
  }
});
