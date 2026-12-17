import { SCENARIOS, SCENARIO_SUMMARIES } from "../demo/scenarios.js";
import { newId } from "../core/utils.js";

const L2_ALERT = {
  source: "prometheus",
  service: "checkout-api",
  alertname: "CheckoutClientErrorRate",
  severity: "medium",
  message: "checkout-api 4xx rate elevated to 3.2% over 5m; downstream health unchanged.",
  labels: { env: "prod", region: "cn-sh", team: "checkout", category: "errors" }
};

export class DemoController {
  constructor({ gateway, demoState, queue, monitor, noise }) {
    this.gateway = gateway;
    this.demoState = demoState;
    this.queue = queue;
    this.monitor = monitor;
    this.noise = noise;
  }

  presets() {
    return [
      ...SCENARIO_SUMMARIES.map((scenario) => ({
        id: scenario.id,
        label: scenario.label,
        description: scenario.description,
        severity: scenario.severity,
        expectedTier: scenario.id === "synthetic-noise" ? "L1" : scenario.id === "kafka-poison" ? "L3" : "L3",
        kind: "scenario"
      })),
      {
        id: "duplicate-burst",
        label: "高频告警风暴（40 条重复）",
        description: "40 条完全相同的 Checkout p99 告警并发进入，验证去重、单会话与 Agent 背压保护。",
        severity: "critical",
        expectedTier: "L3",
        kind: "burst"
      },
      {
        id: "l2-medium",
        label: "L2 快速研判样本",
        description: "中等严重度的 4xx 告警，本地判断只输出快速研判，不启用多步工具调查。",
        severity: "medium",
        expectedTier: "L2",
        kind: "single"
      }
    ];
  }

  async inject(presetInput, options = {}) {
    const preset = presetInput === "l1-noise" ? "synthetic-noise" : presetInput === "l2" ? "l2-medium" : presetInput;
    if (preset === "duplicate-burst") {
      const count = Math.max(1, Math.min(200, Number(options.count) || 40));
      this.demoState.set("slow-query");
      this.monitor?.snapshotNow();
      const base = SCENARIOS["slow-query"].alert;
      const runId = newId("burst");
      const alerts = Array.from({ length: count }, (_, index) => ({
        ...base,
        labels: { ...base.labels },
        externalId: `${runId}-${index + 1}`
      }));
      const summary = await this.gateway.ingestMany(alerts, { scenarioId: "slow-query", waitForDeep: false });
      if (options.waitForDeep) await this.queue.waitForIdle();
      return {
        preset,
        scenarioId: "slow-query",
        submitted: count,
        created: summary.created,
        deduplicated: summary.deduplicated,
        merged: summary.merged,
        escalated: summary.escalated,
        incidentIds: summary.incidentIds,
        tiers: summary.tiers,
        queue: this.queue.stats()
      };
    }

    if (preset === "l2-medium") {
      const result = await this.gateway.ingestAlert(
        { ...L2_ALERT, externalId: newId("manual") },
        { waitForDeep: options.waitForDeep }
      );
      this.monitor?.snapshotNow();
      return {
        preset,
        scenarioId: this.demoState.get().scenarioId,
        submitted: 1,
        created: result.created,
        deduplicated: result.deduped,
        merged: result.merged,
        escalated: Boolean(result.escalated),
        incidentIds: [result.incidentId],
        tiers: { [result.tier]: result.created ? 1 : 0 },
        queue: this.queue.stats()
      };
    }

    const scenario = SCENARIOS[preset];
    if (!scenario) throw new Error(`Unknown demo preset: ${presetInput}`);
    this.demoState.set(scenario.id);
    this.monitor?.snapshotNow();
    const result = await this.gateway.ingestAlert(
      { ...scenario.alert, labels: { ...scenario.alert.labels }, externalId: newId("manual") },
      { scenarioId: scenario.id, waitForDeep: Boolean(options.waitForDeep) }
    );
    if (options.waitForDeep) await this.queue.waitForIdle();
    return {
      preset: scenario.id,
      scenarioId: scenario.id,
      submitted: 1,
      created: result.created,
      deduplicated: result.deduped,
      merged: result.merged,
      escalated: Boolean(result.escalated),
      incidentIds: [result.incidentId],
      tiers: { [result.tier]: result.created ? 1 : 0 },
      queue: this.queue.stats()
    };
  }

  reset() {
    this.demoState.clear();
    this.monitor?.snapshotNow();
    return { ok: true, state: this.demoState.get() };
  }
}
