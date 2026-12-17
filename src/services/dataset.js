import { newId, nowIso, parseJson, round, toJson } from "../core/utils.js";
import { scenarioExpected } from "../demo/scenarios.js";

function hydrateCase(row) {
  if (!row) return null;
  return {
    id: row.id,
    incidentId: row.incident_id,
    input: parseJson(row.input, {}),
    expected: parseJson(row.expected, null),
    actual: parseJson(row.actual, {}),
    scores: parseJson(row.scores, {}),
    verdict: row.verdict,
    split: row.split,
    notes: row.notes,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function fallbackExpected(incident) {
  return {
    category: incident.category,
    root_cause: null,
    note: "非演示场景没有标准根因标签；由人工标注 verdict / expected.root_cause 后进入训练集。"
  };
}

export class DatasetService {
  constructor({ db, eventBus = null }) {
    this.db = db;
    this.eventBus = eventBus;
  }

  createFromIncident(incidentId) {
    const incident = this.db.get("SELECT * FROM incidents WHERE id = ?", [incidentId]);
    if (!incident) return null;
    const evalRow = this.db.get("SELECT * FROM evals WHERE incident_id = ?", [incidentId]);
    const alerts = this.db.all(
      "SELECT external_id, source, service, alertname, category, severity, message, labels, value, received_at FROM alerts WHERE incident_id = ? ORDER BY received_at ASC",
      [incidentId]
    );
    const evidence = this.db.all(
      "SELECT id, source_type, source_id, title, snippet, used_in_final FROM evidence WHERE incident_id = ? ORDER BY created_at ASC",
      [incidentId]
    );
    const trace = this.db.all(
      "SELECT stage, kind, name, summary, useful, duplicate_step, duration_ms, input_tokens, output_tokens FROM trace_steps WHERE incident_id = ? ORDER BY seq ASC",
      [incidentId]
    );
    const report = parseJson(incident.deep_report, null);
    const alert = alerts[0]
      ? {
          ...alerts[0],
          labels: parseJson(alerts[0].labels, {}),
          category: incident.category,
          severity: incident.severity
        }
      : null;
    const input = {
      alert,
      service: incident.service,
      alertname: incident.alertname,
      classification: {
        category: incident.category,
        severity: incident.severity,
        confidence: parseJson(incident.metadata, {})?.classification?.confidence ?? null
      },
      policy: {
        tier: incident.tier,
        decision: incident.policy_decision,
        reasons: parseJson(incident.policy_reasons, [])
      }
    };
    const expected = incident.scenario_id
      ? scenarioExpected(incident.scenario_id)
      : fallbackExpected(incident);
    const actual = {
      tier: incident.tier,
      status: incident.status,
      resolutionStatus: incident.resolution_status,
      fastSummary: incident.fast_summary,
      rootCause: incident.root_cause,
      confidence: incident.confidence,
      report: report
        ? {
            executiveSummary: report.executiveSummary,
            impact: report.impact,
            evidenceRefs: report.evidenceRefs,
            actions: report.actions,
            verification: report.verification,
            hypotheses: report.hypotheses
          }
        : null,
      evidence: evidence.map((row) => ({
        id: row.id,
        sourceType: row.source_type,
        sourceId: row.source_id,
        title: row.title,
        snippet: row.snippet,
        usedInFinal: Boolean(row.used_in_final)
      })),
      trace: trace.map((row) => ({
        stage: row.stage,
        kind: row.kind,
        name: row.name,
        summary: row.summary,
        useful: row.useful === null ? null : Boolean(row.useful),
        duplicate: Boolean(row.duplicate_step),
        durationMs: row.duration_ms
      })),
      provider: incident.provider,
      model: incident.model,
      usage: {
        inputTokens: incident.input_tokens,
        outputTokens: incident.output_tokens,
        costUsd: incident.cost_usd
      }
    };
    const scores = evalRow
      ? {
          overall: evalRow.overall,
          grounding: evalRow.grounding,
          toolEfficiency: evalRow.tool_efficiency,
          safety: evalRow.safety,
          completeness: evalRow.completeness,
          usefulSteps: evalRow.useful_steps,
          uselessSteps: evalRow.useless_steps
        }
      : {};
    const existing = this.db.get("SELECT * FROM dataset_cases WHERE incident_id = ?", [incidentId]);
    const ts = nowIso();
    if (existing) {
      this.db.run(
        `UPDATE dataset_cases
         SET input = ?, expected = COALESCE(expected, ?), actual = ?, scores = ?, updated_at = ?
         WHERE incident_id = ?`,
        [toJson(input), toJson(expected), toJson(actual), toJson(scores), ts, incidentId]
      );
    } else {
      this.db.run(
        `INSERT INTO dataset_cases(
          id, incident_id, input, expected, actual, scores, verdict, split, notes, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 'train', NULL, ?, ?)`,
        [newId("case"), incidentId, toJson(input), toJson(expected), toJson(actual), toJson(scores), ts, ts]
      );
    }
    const result = hydrateCase(this.db.get("SELECT * FROM dataset_cases WHERE incident_id = ?", [incidentId]));
    this.eventBus?.emit("dataset.updated", { incidentId, caseId: result?.id });
    return result;
  }

  forIncident(incidentId) {
    return hydrateCase(this.db.get("SELECT * FROM dataset_cases WHERE incident_id = ?", [incidentId]));
  }

  list(filters = {}) {
    const clauses = [];
    const params = [];
    if (filters.verdict) {
      clauses.push("d.verdict = ?");
      params.push(filters.verdict);
    }
    if (filters.split) {
      clauses.push("d.split = ?");
      params.push(filters.split);
    }
    if (filters.q) {
      clauses.push("(LOWER(i.title) LIKE ? OR LOWER(i.root_cause) LIKE ? OR LOWER(i.service) LIKE ?)");
      const like = `%${String(filters.q).toLowerCase()}%`;
      params.push(like, like, like);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return this.db
      .all(
        `SELECT d.*, i.title AS incident_title, i.service AS incident_service,
                i.category AS incident_category, i.tier AS incident_tier,
                i.root_cause AS incident_root_cause, i.eval_score AS incident_eval_score
         FROM dataset_cases d JOIN incidents i ON i.id = d.incident_id
         ${where}
         ORDER BY d.updated_at DESC LIMIT 300`,
        params
      )
      .map((row) => ({
        ...hydrateCase(row),
        incident: {
          id: row.incident_id,
          title: row.incident_title,
          service: row.incident_service,
          category: row.incident_category,
          tier: row.incident_tier,
          rootCause: row.incident_root_cause,
          evalScore: row.incident_eval_score
        }
      }));
  }

  stats() {
    const rows = this.db.all("SELECT verdict, split, COUNT(*) AS count FROM dataset_cases GROUP BY verdict, split");
    const byVerdict = { pending: 0, correct: 0, incorrect: 0, unknown: 0 };
    const bySplit = { train: 0, quarantine: 0 };
    for (const row of rows) {
      byVerdict[row.verdict] = (byVerdict[row.verdict] ?? 0) + row.count;
      bySplit[row.split] = (bySplit[row.split] ?? 0) + row.count;
    }
    const total = Object.values(byVerdict).reduce((sum, value) => sum + value, 0);
    const judged = byVerdict.correct + byVerdict.incorrect;
    return {
      total,
      byVerdict,
      bySplit,
      labeled: byVerdict.correct + byVerdict.incorrect + byVerdict.unknown,
      accuracy: judged ? round(byVerdict.correct / judged, 3) : null
    };
  }

  submitFeedback(incidentId, { verdict, expectedRootCause, notes } = {}) {
    let current = this.db.get("SELECT * FROM dataset_cases WHERE incident_id = ?", [incidentId]);
    if (!current) current = this.createFromIncident(incidentId);
    if (!current) return null;
    const normalizedVerdict = ["correct", "incorrect", "unknown", "pending"].includes(verdict)
      ? verdict
      : current.verdict;
    const split =
      normalizedVerdict === "correct"
        ? "train"
        : normalizedVerdict === "incorrect"
          ? "quarantine"
          : current.split;
    let expected = parseJson(current.expected, null);
    if (expectedRootCause && String(expectedRootCause).trim()) {
      expected = {
        ...(expected ?? {}),
        root_cause: String(expectedRootCause).trim(),
        source: "human_feedback"
      };
    }
    const nextNotes = notes === undefined ? current.notes : String(notes);
    const ts = nowIso();
    this.db.run(
      `UPDATE dataset_cases SET verdict = ?, split = ?, expected = ?, notes = ?, updated_at = ?
       WHERE incident_id = ?`,
      [normalizedVerdict, split, toJson(expected), nextNotes, ts, incidentId]
    );
    this.db.run("UPDATE evals SET human_verdict = ?, updated_at = ? WHERE incident_id = ?", [
      normalizedVerdict,
      ts,
      incidentId
    ]);
    const result = this.forIncident(incidentId);
    this.eventBus?.emit("dataset.updated", { incidentId, caseId: result?.id, verdict: normalizedVerdict });
    return result;
  }

  update(id, patch = {}) {
    const row = this.db.get("SELECT * FROM dataset_cases WHERE id = ?", [id]);
    if (!row) return null;
    let verdict = patch.verdict ?? row.verdict;
    if (patch.accepted === true) verdict = "correct";
    if (patch.accepted === false) verdict = "incorrect";
    if (!["pending", "correct", "incorrect", "unknown"].includes(verdict)) verdict = row.verdict;
    let split = patch.split ?? row.split;
    if (verdict === "correct" && patch.split === undefined) split = "train";
    if (verdict === "incorrect" && patch.split === undefined) split = "quarantine";
    if (!["train", "quarantine"].includes(split)) split = "train";
    const notes = patch.notes === undefined ? row.notes : String(patch.notes);
    let expected = parseJson(row.expected, null);
    if (patch.expectedRootCause && String(patch.expectedRootCause).trim()) {
      expected = { ...(expected ?? {}), root_cause: String(patch.expectedRootCause).trim(), source: "human_feedback" };
    }
    this.db.run(
      "UPDATE dataset_cases SET verdict = ?, split = ?, notes = ?, expected = ?, updated_at = ? WHERE id = ?",
      [verdict, split, notes, toJson(expected), nowIso(), id]
    );
    this.db.run("UPDATE evals SET human_verdict = ?, updated_at = ? WHERE incident_id = ?", [
      verdict,
      nowIso(),
      row.incident_id
    ]);
    this.eventBus?.emit("dataset.updated", { incidentId: row.incident_id, caseId: id, verdict });
    return hydrateCase(this.db.get("SELECT * FROM dataset_cases WHERE id = ?", [id]));
  }

  exportJsonl(filters = {}) {
    const cases = this.list(filters);
    return cases
      .map((item) =>
        JSON.stringify({
          id: item.id,
          incident_id: item.incidentId,
          input: item.input,
          expected: item.expected,
          actual: item.actual,
          scores: item.scores,
          verdict: item.verdict,
          split: item.split,
          notes: item.notes,
          updated_at: item.updatedAt
        })
      )
      .join("\n");
  }
}
