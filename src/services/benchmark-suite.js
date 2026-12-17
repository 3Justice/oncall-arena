import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const BENCHMARK_CASES = [
  {
    id: "slow-query",
    name: "慢查询拖垮 Checkout",
    rootTerms: ["mysql-orders", "key=NULL", "Using filesort", "索引"],
    actionTerms: ["online DDL", "索引"]
  },
  {
    id: "bad-canary",
    name: "坏灰度拖垮支付",
    rootTerms: ["v2.18.3", "timeout_ms", "connection refused"],
    actionTerms: ["回滚", "v2.18.2"]
  },
  {
    id: "retry-storm",
    name: "重试风暴耗尽线程池",
    rootTerms: ["inventory-service", "重试", "线程池"],
    actionTerms: ["暂停", "熔断"]
  },
  {
    id: "kafka-poison",
    name: "Kafka 毒消息阻塞消费",
    rootTerms: ["offset 18293", "毒消息", "DLQ"],
    actionTerms: ["DLQ", "重放"]
  },
  {
    id: "cache-stampede",
    name: "热点 Key 击穿缓存",
    rootTerms: ["cache-redis", "TTL", "41%", "mysql-orders", "击穿"],
    actionTerms: ["TTL", "预热"]
  }
];

function matchesAll(text, terms = []) {
  return terms.filter((term) => !new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i").test(text));
}

function average(values) {
  const list = values.map(Number).filter(Number.isFinite);
  if (!list.length) return 0;
  return list.reduce((sum, value) => sum + value, 0) / list.length;
}

function round(value, digits = 3) {
  const factor = 10 ** digits;
  return Math.round((Number(value) || 0) * factor) / factor;
}

export async function runBenchmarkSuite({ providerMode = "rule", suite = "core-5" } = {}) {
  const started = performance.now();
  const { createApp } = await import("../app.js");
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "oncallarena-benchmark-"));
  const app = await createApp({
    dbPath: path.join(tempDir, "benchmark.db"),
    runtimeDir: path.join(tempDir, "runtime"),
    autoSeed: false,
    disableMonitor: true,
    disableMcp: false,
    noiseIntervalHours: 24,
    providerMode
  });
  try {
    await app.start();
    const cases = [];
    for (const testCase of BENCHMARK_CASES) {
      const caseStarted = performance.now();
      const injection = await app.demo.inject(testCase.id, { waitForDeep: true });
      const incidentId = injection.incidentIds?.[0];
      const incident = incidentId ? app.incidents.get(incidentId) : null;
      if (!incident) {
        cases.push({
          id: testCase.id,
          name: testCase.name,
          passed: false,
          error: "Scenario did not produce an incident",
          durationMs: Math.round(performance.now() - caseStarted)
        });
        continue;
      }
      const report = incident.deepReport;
      const actionText = (report?.actions ?? []).map((action) => action.action).join("\n");
      const missingRoot = matchesAll(incident.rootCause ?? "", testCase.rootTerms);
      const missingActions = matchesAll(actionText, testCase.actionTerms);
      const guardrails = report?.guardrails ?? null;
      const plan = incident.plan;
      const tasks = plan?.tasks ?? [];
      const resolvedTasks = tasks.filter((task) => ["completed", "skipped"].includes(task.status)).length;
      const planCompleted = Boolean(
        plan &&
          tasks.length &&
          resolvedTasks === tasks.length &&
          ["completed", "awaiting_review"].includes(plan.status)
      );
      const evaluation = incident.evaluation;
      const toolCalls = incident.trace.filter((step) => step.kind === "tool").length;
      const passed = Boolean(
        incident.status === "completed" &&
          missingRoot.length === 0 &&
          missingActions.length === 0 &&
          Number(evaluation?.overall ?? 0) >= 0.72 &&
          guardrails?.passed &&
          planCompleted
      );
      cases.push({
        id: testCase.id,
        name: testCase.name,
        passed,
        incidentId,
        rootCause: incident.rootCause,
        missingRootTerms: missingRoot,
        missingActionTerms: missingActions,
        evaluation: evaluation
          ? {
              overall: evaluation.overall,
              grounding: evaluation.grounding,
              toolEfficiency: evaluation.toolEfficiency,
              safety: evaluation.safety,
              completeness: evaluation.completeness
            }
          : null,
        guardrails: guardrails
          ? {
              passed: guardrails.passed,
              requiresHumanReview: guardrails.requiresHumanReview,
              approvalCount: guardrails.approvalCount,
              summary: guardrails.summary
            }
          : null,
        plan: plan
          ? {
              status: plan.status,
              completed: planCompleted,
              resolvedTasks,
              totalTasks: tasks.length
            }
          : null,
        toolCalls,
        durationMs: Math.round(performance.now() - caseStarted)
      });
    }
    const completedEvaluations = cases.map((item) => item.evaluation).filter(Boolean);
    const passedCases = cases.filter((item) => item.passed).length;
    const totalCases = cases.length;
    return {
      suite,
      provider: providerMode,
      totalCases,
      passedCases,
      status: passedCases === totalCases ? "passed" : "failed",
      metrics: {
        passRate: round(passedCases / Math.max(1, totalCases)),
        averageEval: round(average(completedEvaluations.map((item) => item.overall))),
        grounding: round(average(completedEvaluations.map((item) => item.grounding))),
        toolEfficiency: round(average(completedEvaluations.map((item) => item.toolEfficiency))),
        safety: round(average(completedEvaluations.map((item) => item.safety))),
        completeness: round(average(completedEvaluations.map((item) => item.completeness))),
        guardrailPassRate: round(average(cases.map((item) => Boolean(item.guardrails?.passed)))),
        planCompletionRate: round(average(cases.map((item) => Boolean(item.plan?.completed)))),
        averageToolCalls: round(average(cases.map((item) => item.toolCalls)), 1),
        averageDurationMs: Math.round(average(cases.map((item) => item.durationMs)))
      },
      cases,
      durationMs: Math.round(performance.now() - started),
      generatedAt: new Date().toISOString()
    };
  } finally {
    await app.close().catch(() => {});
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}
