#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/app.js";
import { truncate } from "../src/core/utils.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oncallarena-demo-"));
const startedAt = performance.now();
let app;

function printSection(title) {
  console.log(`\n${title}`);
  console.log("─".repeat(Math.max(18, title.length + 4)));
}

function printIncidentLine(incident) {
  const score = incident.evalScore == null ? "n/a" : incident.evalScore.toFixed(3);
  console.log(
    `  ${incident.tier.padEnd(2)}  ${incident.category.padEnd(11)}  eval=${score.padEnd(5)}  ${truncate(
      incident.rootCause ?? incident.fastSummary?.summary ?? incident.title,
      86
    )}`
  );
}

try {
  app = await createApp({
    dbPath: path.join(dir, "demo.db"),
    runtimeDir: path.join(dir, "runtime"),
    autoSeed: true,
    disableMonitor: true
  });
  await app.start();

  const mcp = app.mcp.status();
  printSection("OncallArena · deterministic demo");
  console.log(`  Mode           local-first · ${app.providers.status().activeProvider}`);
  console.log(
    `  MCP            ${mcp.servers[0]?.transport ?? "none"} · ${mcp.totalTools} tools via ${mcp.servers[0]?.id ?? "n/a"}`
  );
  console.log(`  Seed incidents ${app.bootstrapResult?.incidentIds?.length ?? 0} · noise findings ${app.noise.list().length}`);

  printSection("Inject remaining fault families");
  for (const preset of ["retry-storm", "kafka-poison", "cache-stampede"]) {
    const result = await app.demo.inject(preset, { waitForDeep: true });
    const incident = app.incidents.get(result.incidentIds[0]);
    console.log(`  ${preset.padEnd(16)} → ${incident.tier} · ${incident.status} · eval=${incident.evalScore?.toFixed(3)}`);
    console.log(`    ${truncate(incident.rootCause, 112)}`);
  }

  printSection("High-frequency alert storm");
  const burst = await app.demo.inject("duplicate-burst", { count: 40, waitForDeep: true });
  console.log(
    `  submitted=${burst.submitted} · created=${burst.created} · deduplicated=${burst.deduplicated} · incidents=${burst.incidentIds.length}`
  );
  console.log(
    `  queue active=${burst.queue.active} pending=${burst.queue.pending} · completed deep runs=${burst.queue.completed}`
  );

  const incidents = app.incidents.list({ limit: 50 }).incidents;
  printSection("Incident arena");
  for (const incident of incidents.sort((a, b) => String(a.tier).localeCompare(String(b.tier)))) {
    printIncidentLine(incident);
  }

  const evals = app.evaluator.overview().summary;
  const dataset = app.dataset.stats();
  printSection("Evaluation & dataset loop");
  console.log(
    `  avg=${evals.overall.toFixed(3)} · grounding=${evals.grounding.toFixed(3)} · efficiency=${evals.toolEfficiency.toFixed(
      3
    )} · safety=${evals.safety.toFixed(3)} · completeness=${evals.completeness.toFixed(3)}`
  );
  console.log(
    `  trace steps ${evals.totalSteps} · useful ${evals.usefulSteps} · low-utility ${evals.uselessSteps}`
  );
  console.log(
    `  dataset cases=${dataset.total} · pending=${dataset.byVerdict.pending} · train=${dataset.bySplit.train} · quarantine=${dataset.bySplit.quarantine}`
  );
  console.log(`  completed in ${Math.round(performance.now() - startedAt)}ms (temporary database removed on exit)`);
  console.log("");
} catch (error) {
  console.error("[oncallarena] demo failed:", error);
  process.exitCode = 1;
} finally {
  if (app) await app.close().catch(() => {});
  fs.rmSync(dir, { recursive: true, force: true });
}
