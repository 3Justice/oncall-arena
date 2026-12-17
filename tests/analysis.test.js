import test from "node:test";
import assert from "node:assert/strict";
import { ToolSession } from "../src/agents/tool-session.js";
import { createTestApp } from "./helpers.js";

const FAULT_EXPECTATIONS = [
  {
    id: "slow-query",
    rootTerms: ["mysql-orders", "key=NULL", "Using filesort", "索引"],
    actionTerms: ["online DDL", "索引"]
  },
  {
    id: "bad-canary",
    rootTerms: ["v2.18.3", "timeout_ms", "connection refused"],
    actionTerms: ["回滚", "v2.18.2"]
  },
  {
    id: "retry-storm",
    rootTerms: ["inventory-service", "重试", "线程池"],
    actionTerms: ["暂停", "熔断"]
  },
  {
    id: "kafka-poison",
    rootTerms: ["offset 18293", "毒消息", "DLQ"],
    actionTerms: ["DLQ", "重放"]
  },
  {
    id: "cache-stampede",
    rootTerms: ["cache-redis", "TTL", "41%", "mysql-orders", "击穿"],
    actionTerms: ["TTL", "预热"]
  }
];

test("produces evidence-grounded root causes and evaluation artifacts for every fault family", async () => {
  const { app, cleanup } = await createTestApp();
  try {
    for (const expectation of FAULT_EXPECTATIONS) {
      const result = await app.demo.inject(expectation.id, { waitForDeep: true });
      assert.equal(result.created, true, expectation.id);
      assert.equal(result.tiers.L3, 1, expectation.id);
      const incident = app.incidents.get(result.incidentIds[0]);
      assert.equal(incident.status, "completed", expectation.id);
      assert.equal(incident.category, expectation.id === "bad-canary" ? "deployment" : expectation.id === "retry-storm" ? "resource" : expectation.id === "kafka-poison" ? "queue" : expectation.id === "cache-stampede" ? "cache" : "latency");

      for (const term of expectation.rootTerms) {
        assert.match(incident.rootCause, new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"), `${expectation.id} rootCause missing ${term}`);
      }
      const actionText = incident.deepReport.actions.map((action) => action.action).join("\n");
      for (const term of expectation.actionTerms) {
        assert.match(actionText, new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"), `${expectation.id} actions missing ${term}`);
      }

      assert.ok(incident.trace.some((step) => step.kind === "tool"), expectation.id);
      assert.ok(incident.evidence.some((item) => item.usedInFinal), expectation.id);
      assert.ok(incident.evaluation.overall >= 0.72, `${expectation.id} eval=${incident.evaluation.overall}`);
      assert.ok(incident.evaluation.details.citedEvidenceIds.length > 0, expectation.id);
      assert.ok(incident.datasetCase, expectation.id);
      assert.equal(incident.datasetCase.verdict, "pending", expectation.id);
    }
  } finally {
    await cleanup();
  }
});

test("marks duplicate tool calls as low-utility and records them in the evaluation trace", async () => {
  const { app, cleanup } = await createTestApp();
  try {
    const result = await app.demo.inject("slow-query", { waitForDeep: true });
    const incidentId = result.incidentIds[0];
    const session = new ToolSession({
      db: app.db,
      mcp: app.mcp,
      trace: app.trace,
      incidentId,
      maxCalls: 4
    });

    const first = await session.call("observability.query_metrics", {
      service: "checkout-api",
      window: "15m"
    });
    const second = await session.call("observability.query_metrics", {
      service: "checkout-api",
      window: "15m"
    });
    assert.equal(first.duplicate, false);
    assert.equal(second.duplicate, true);
    assert.equal(second.durationMs, 0);

    const evaluation = app.evaluator.evaluate(incidentId);
    assert.equal(evaluation.details.duplicateStepIds.length, 1);
    assert.ok(evaluation.details.uselessStepIds.includes(second.stepId));
    const duplicateStep = app.incidents.get(incidentId).trace.find((step) => step.id === second.stepId);
    assert.equal(duplicateStep.duplicateStep, true);
    assert.equal(duplicateStep.useful, false);
  } finally {
    await cleanup();
  }
});
