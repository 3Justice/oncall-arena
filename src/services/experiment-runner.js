import { newId, nowIso, parseJson, toJson, truncate } from "../core/utils.js";
import { runBenchmarkSuite } from "./benchmark-suite.js";

function hydrateRun(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    suite: row.suite,
    status: row.status,
    provider: row.provider,
    totalCases: row.total_cases,
    passedCases: row.passed_cases,
    metrics: parseJson(row.metrics, null),
    cases: parseJson(row.cases, []),
    error: row.error ?? null,
    createdAt: row.created_at,
    completedAt: row.completed_at
  };
}

export class ExperimentService {
  constructor({ db, eventBus = null, runner = runBenchmarkSuite }) {
    this.db = db;
    this.eventBus = eventBus;
    this.runner = runner;
  }

  list(limit = 12) {
    const safeLimit = Math.max(1, Math.min(50, Number(limit) || 12));
    return this.db
      .all("SELECT * FROM experiment_runs ORDER BY created_at DESC LIMIT ?", [safeLimit])
      .map(hydrateRun);
  }

  latest() {
    return hydrateRun(this.db.get("SELECT * FROM experiment_runs ORDER BY created_at DESC LIMIT 1"));
  }

  get(id) {
    return hydrateRun(this.db.get("SELECT * FROM experiment_runs WHERE id = ?", [id]));
  }

  async run({ suite = "core-5", providerMode = "rule", name = null } = {}) {
    const id = newId("exp");
    const createdAt = nowIso();
    const label = name || `核心故障回归 · ${providerMode}`;
    this.db.run(
      `INSERT INTO experiment_runs(id, name, suite, status, provider, created_at)
       VALUES (?, ?, ?, 'running', ?, ?)`,
      [id, label, suite, providerMode, createdAt]
    );
    this.eventBus?.emit("experiment.updated", { id, status: "running" });
    try {
      const result = await this.runner({ providerMode, suite });
      const completedAt = nowIso();
      this.db.run(
        `UPDATE experiment_runs
         SET status = ?, total_cases = ?, passed_cases = ?, metrics = ?, cases = ?, completed_at = ?
         WHERE id = ?`,
        [
          result.status,
          result.totalCases,
          result.passedCases,
          toJson(result.metrics),
          toJson(result.cases),
          completedAt,
          id
        ]
      );
      this.eventBus?.emit("experiment.updated", {
        id,
        status: result.status,
        passedCases: result.passedCases,
        totalCases: result.totalCases
      });
      return this.get(id);
    } catch (error) {
      const completedAt = nowIso();
      this.db.run(
        "UPDATE experiment_runs SET status = 'failed', error = ?, completed_at = ? WHERE id = ?",
        [truncate(error?.message ?? error, 500), completedAt, id]
      );
      this.eventBus?.emit("experiment.updated", { id, status: "failed" });
      return this.get(id);
    }
  }
}
