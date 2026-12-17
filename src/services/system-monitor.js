import { currentMetrics, SCENARIOS, serviceHealth, SERVICE_IDS } from "../demo/scenarios.js";
import { nowIso } from "../core/utils.js";

function defaultSeries(current) {
  return Array.from({ length: 12 }, (_, index) => ({
    ts: new Date(Date.now() - (11 - index) * 65000).toISOString(),
    latency_ms: Number(current.latency_ms),
    error_rate: Number(current.error_rate),
    cpu: Number(current.cpu),
    memory: Number(current.memory),
    queue_lag: Number(current.queue_lag),
    qps: Number(current.qps)
  }));
}

export class SystemMonitor {
  constructor({ db, eventBus, demoState, config, topology }) {
    this.db = db;
    this.eventBus = eventBus;
    this.demoState = demoState;
    this.config = config;
    this.topology = topology;
    this.timer = null;
    this.running = false;
    this.lastSummary = null;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.snapshotNow();
    const interval = Math.max(500, Number(this.config.monitorIntervalMs ?? 4000));
    this.timer = setInterval(() => this.snapshotNow(), interval);
    this.timer.unref?.();
  }

  close() {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  scenarioId() {
    const state = this.demoState.get();
    return state.active ? state.scenarioId : null;
  }

  snapshotNow() {
    const scenarioId = this.scenarioId();
    const ts = nowIso();
    const counts = { healthy: 0, degraded: 0, critical: 0 };
    for (const service of SERVICE_IDS) {
      const metrics = currentMetrics(service, scenarioId);
      const status = serviceHealth(service, scenarioId);
      counts[status] = (counts[status] ?? 0) + 1;
      this.db.run(
        `INSERT INTO service_snapshots(
          service, ts, status, latency_ms, error_rate, cpu, memory, queue_lag, qps, metadata
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          service,
          ts,
          status,
          Number(metrics.latency_ms),
          Number(metrics.error_rate),
          Number(metrics.cpu),
          Number(metrics.memory),
          Number(metrics.queue_lag),
          Number(metrics.qps),
          JSON.stringify({ scenarioId })
        ]
      );
    }
    const pruneBefore = new Date(Date.now() - 6 * 3600000).toISOString();
    this.db.run("DELETE FROM service_snapshots WHERE ts < ?", [pruneBefore]);
    const scenario = scenarioId ? SCENARIOS[scenarioId] : null;
    this.lastSummary = {
      updatedAt: ts,
      scenarioId,
      activeFault: scenario
        ? {
            id: scenario.id,
            label: scenario.label,
            description: scenario.description,
            severity: scenario.severity,
            category: scenario.category
          }
        : null,
      summary: {
        ...counts,
        services: SERVICE_IDS.length
      }
    };
    this.eventBus?.emit("system.updated", this.lastSummary);
    return this.lastSummary;
  }

  getState(limit = 30) {
    const bounded = Math.max(2, Math.min(80, Number(limit) || 30));
    const scenarioId = this.scenarioId();
    const scenario = scenarioId ? SCENARIOS[scenarioId] : null;
    const nodes = this.topology?.nodes ?? [];
    const services = nodes.map((node) => {
      const rows = this.db
        .all(
          `SELECT ts, status, latency_ms, error_rate, cpu, memory, queue_lag, qps
           FROM service_snapshots WHERE service = ? ORDER BY ts DESC LIMIT ?`,
          [node.id, bounded]
        )
        .reverse();
      let series;
      let current;
      let status;
      if (rows.length) {
        series = rows.map((row) => ({
          ts: row.ts,
          latency_ms: row.latency_ms,
          error_rate: row.error_rate,
          cpu: row.cpu,
          memory: row.memory,
          queue_lag: row.queue_lag,
          qps: row.qps
        }));
        current = series.at(-1);
        status = rows.at(-1).status;
      } else {
        const metrics = currentMetrics(node.id, scenarioId);
        current = { ...metrics, ts: nowIso() };
        series = defaultSeries(metrics);
        status = serviceHealth(node.id, scenarioId);
      }
      return {
        id: node.id,
        name: node.name,
        domain: node.domain,
        tier: node.tier,
        owner: node.owner,
        description: node.description,
        slo_ms: node.slo_ms,
        x: node.x,
        y: node.y,
        status,
        current,
        series,
        sparkline: series.map((sample) => sample.latency_ms)
      };
    });
    const summary = services.reduce(
      (acc, service) => {
        acc[service.status] = (acc[service.status] ?? 0) + 1;
        return acc;
      },
      { healthy: 0, degraded: 0, critical: 0 }
    );
    return {
      updatedAt: this.db.get("SELECT MAX(ts) AS ts FROM service_snapshots")?.ts ?? nowIso(),
      scenarioId,
      activeFault: scenario
        ? {
            id: scenario.id,
            label: scenario.label,
            description: scenario.description,
            severity: scenario.severity,
            category: scenario.category
          }
        : null,
      summary: { ...summary, services: services.length },
      services
    };
  }

  heartbeat(payload = {}) {
    const service = String(payload.service ?? "").trim();
    if (!service) throw new Error("service is required");
    const current = payload.metrics ?? payload;
    const status = ["healthy", "degraded", "critical"].includes(payload.status)
      ? payload.status
      : Number(current.error_rate ?? 0) > 5
        ? "critical"
        : Number(current.error_rate ?? 0) > 1
          ? "degraded"
          : "healthy";
    const ts = payload.ts ? new Date(payload.ts).toISOString() : nowIso();
    this.db.run(
      `INSERT INTO service_snapshots(
        service, ts, status, latency_ms, error_rate, cpu, memory, queue_lag, qps, metadata
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        service,
        ts,
        status,
        Number(current.latency_ms ?? current.latencyMs ?? 0),
        Number(current.error_rate ?? current.errorRate ?? 0),
        Number(current.cpu ?? 0),
        Number(current.memory ?? 0),
        Number(current.queue_lag ?? current.queueLag ?? 0),
        Number(current.qps ?? 0),
        JSON.stringify({ source: "external_heartbeat" })
      ]
    );
    this.eventBus?.emit("system.updated", { updatedAt: ts, externalService: service, status });
    return { accepted: true, service, status, ts };
  }
}
