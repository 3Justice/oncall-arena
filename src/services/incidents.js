import { CATEGORY_LABELS } from "../core/classifier.js";
import { nowIso, parseJson, toJson } from "../core/utils.js";

const COLUMN_MAP = {
  mergeKey: "merge_key",
  title: "title",
  service: "service",
  alertname: "alertname",
  category: "category",
  severity: "severity",
  status: "status",
  resolutionStatus: "resolution_status",
  tier: "tier",
  policyDecision: "policy_decision",
  policyReasons: "policy_reasons",
  fastSummary: "fast_summary",
  deepReport: "deep_report",
  rootCause: "root_cause",
  confidence: "confidence",
  alertCount: "alert_count",
  duplicateCount: "duplicate_count",
  mergedCount: "merged_count",
  firstSeenAt: "first_seen_at",
  lastSeenAt: "last_seen_at",
  updatedAt: "updated_at",
  completedAt: "completed_at",
  triageLatencyMs: "triage_latency_ms",
  deepLatencyMs: "deep_latency_ms",
  provider: "provider",
  model: "model",
  inputTokens: "input_tokens",
  outputTokens: "output_tokens",
  costUsd: "cost_usd",
  evalScore: "eval_score",
  scenarioId: "scenario_id",
  metadata: "metadata"
};

const JSON_FIELDS = new Set(["policyReasons", "fastSummary", "deepReport", "metadata"]);

function hydratePlan(row) {
  if (!row) return null;
  return {
    incidentId: row.incident_id,
    runId: row.run_id,
    status: row.status,
    tasks: parseJson(row.tasks, []),
    hypotheses: parseJson(row.hypotheses, []),
    checkpoint: parseJson(row.checkpoint, {}),
    budget: parseJson(row.budget, {}),
    quality: parseJson(row.quality, null),
    history: parseJson(row.history, []),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function hydrateSummary(row) {
  if (!row) return null;
  return {
    id: row.id,
    mergeKey: row.merge_key,
    title: row.title,
    service: row.service,
    alertname: row.alertname,
    category: row.category,
    categoryLabel: CATEGORY_LABELS[row.category] ?? row.category,
    severity: row.severity,
    status: row.status,
    resolutionStatus: row.resolution_status,
    tier: row.tier,
    policyDecision: row.policy_decision,
    policyReasons: parseJson(row.policy_reasons, []),
    fastSummary: parseJson(row.fast_summary, null),
    deepReport: parseJson(row.deep_report, null),
    rootCause: row.root_cause,
    confidence: row.confidence,
    alertCount: row.alert_count,
    duplicateCount: row.duplicate_count,
    mergedCount: row.merged_count,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
    triageLatencyMs: row.triage_latency_ms,
    deepLatencyMs: row.deep_latency_ms,
    provider: row.provider,
    model: row.model,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    costUsd: row.cost_usd,
    evalScore: row.eval_score,
    scenarioId: row.scenario_id,
    metadata: parseJson(row.metadata, {})
  };
}

export class IncidentService {
  constructor({ db, eventBus = null }) {
    this.db = db;
    this.eventBus = eventBus;
  }

  hydrate(row) {
    return hydrateSummary(row);
  }

  list(filters = {}) {
    const clauses = [];
    const params = [];
    if (filters.status) {
      const statuses = String(filters.status).split(",").map((item) => item.trim()).filter(Boolean);
      if (statuses.length) {
        clauses.push(`status IN (${statuses.map(() => "?").join(",")})`);
        params.push(...statuses);
      }
    }
    if (filters.tier) {
      clauses.push("tier = ?");
      params.push(filters.tier);
    }
    if (filters.category) {
      clauses.push("category = ?");
      params.push(filters.category);
    }
    if (filters.service) {
      clauses.push("service = ?");
      params.push(filters.service);
    }
    if (filters.q) {
      clauses.push("(LOWER(title) LIKE ? OR LOWER(service) LIKE ? OR LOWER(root_cause) LIKE ? OR LOWER(alertname) LIKE ?)");
      const like = `%${String(filters.q).toLowerCase()}%`;
      params.push(like, like, like, like);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(200, Math.max(1, Number(filters.limit) || 100));
    const offset = Math.max(0, Number(filters.offset) || 0);
    const total = this.db.get(`SELECT COUNT(*) AS count FROM incidents ${where}`, params)?.count ?? 0;
    const incidents = this.db
      .all(`SELECT * FROM incidents ${where} ORDER BY last_seen_at DESC LIMIT ? OFFSET ?`, [
        ...params,
        limit,
        offset
      ])
      .map(hydrateSummary);
    return { incidents, total };
  }

  get(id) {
    const row = this.db.get("SELECT * FROM incidents WHERE id = ?", [id]);
    if (!row) return null;
    const incident = hydrateSummary(row);
    const alerts = this.db
      .all("SELECT * FROM alerts WHERE incident_id = ? ORDER BY received_at ASC", [id])
      .map((alert) => ({
        id: alert.id,
        externalId: alert.external_id,
        fingerprint: alert.fingerprint,
        source: alert.source,
        service: alert.service,
        alertname: alert.alertname,
        category: alert.category,
        severity: alert.severity,
        message: alert.message,
        labels: parseJson(alert.labels, {}),
        value: alert.value,
        status: alert.status,
        incidentId: alert.incident_id,
        receivedAt: alert.received_at,
        processedAt: alert.processed_at,
        deduped: Boolean(alert.deduped),
        processingAction: alert.processing_action,
        classification: parseJson(alert.classification, null)
      }));
    const trace = this.db
      .all("SELECT * FROM trace_steps WHERE incident_id = ? ORDER BY seq ASC", [id])
      .map((step) => ({
        id: step.id,
        incidentId: step.incident_id,
        seq: step.seq,
        stage: step.stage,
        kind: step.kind,
        name: step.name,
        summary: step.summary,
        input: parseJson(step.input, null),
        output: parseJson(step.output, null),
        evidenceIds: parseJson(step.evidence_ids, []),
        utilityScore: step.utility_score,
        useful: step.useful === null ? null : Boolean(step.useful),
        duplicateStep: Boolean(step.duplicate_step),
        durationMs: step.duration_ms,
        inputTokens: step.input_tokens,
        outputTokens: step.output_tokens,
        costUsd: step.cost_usd,
        createdAt: step.created_at
      }));
    const evidence = this.db
      .all("SELECT * FROM evidence WHERE incident_id = ? ORDER BY created_at ASC", [id])
      .map((item) => ({
        id: item.id,
        incidentId: item.incident_id,
        stepId: item.step_id,
        sourceType: item.source_type,
        sourceId: item.source_id,
        title: item.title,
        snippet: item.snippet,
        payload: parseJson(item.payload, null),
        confidence: item.confidence,
        usedInFinal: Boolean(item.used_in_final),
        createdAt: item.created_at
      }));
    const evalRow = this.db.get("SELECT * FROM evals WHERE incident_id = ?", [id]);
    const evaluation = evalRow
      ? {
          id: evalRow.id,
          incidentId: evalRow.incident_id,
          overall: evalRow.overall,
          grounding: evalRow.grounding,
          toolEfficiency: evalRow.tool_efficiency,
          safety: evalRow.safety,
          completeness: evalRow.completeness,
          usefulSteps: evalRow.useful_steps,
          uselessSteps: evalRow.useless_steps,
          totalSteps: evalRow.total_steps,
          rubric: parseJson(evalRow.rubric, []),
          details: parseJson(evalRow.details, {}),
          humanVerdict: evalRow.human_verdict,
          createdAt: evalRow.created_at,
          updatedAt: evalRow.updated_at
        }
      : null;
    const caseRow = this.db.get("SELECT id, verdict, split, notes FROM dataset_cases WHERE incident_id = ?", [id]);
    const planRow = this.db.get("SELECT * FROM investigation_plans WHERE incident_id = ?", [id]);
    return {
      ...incident,
      alerts,
      trace,
      evidence,
      evaluation,
      plan: hydratePlan(planRow),
      datasetCase: caseRow
        ? { id: caseRow.id, verdict: caseRow.verdict, split: caseRow.split, notes: caseRow.notes }
        : null
    };
  }

  update(id, patch = {}) {
    const fields = [];
    const params = [];
    for (const [key, column] of Object.entries(COLUMN_MAP)) {
      if (!(key in patch)) continue;
      fields.push(`${column} = ?`);
      let value = patch[key];
      if (JSON_FIELDS.has(key)) {
        if (value !== null && typeof value !== "string") value = toJson(value);
      }
      params.push(value === undefined ? null : value);
    }
    if (!fields.length) return this.get(id);
    if (!("updatedAt" in patch)) {
      fields.push("updated_at = ?");
      params.push(nowIso());
    }
    params.push(id);
    this.db.run(`UPDATE incidents SET ${fields.join(", ")} WHERE id = ?`, params);
    return this.get(id);
  }

  emitUpdated(id, extra = {}) {
    const incident = this.get(id);
    this.eventBus?.emit("incident.updated", {
      incidentId: id,
      status: incident?.status,
      tier: incident?.tier,
      resolutionStatus: incident?.resolutionStatus,
      ...extra
    });
    return incident;
  }
}
