import { clamp, mean, newId, nowIso, parseJson, round, toJson } from "../core/utils.js";

const WEIGHTS = {
  grounding: 0.35,
  tool_efficiency: 0.2,
  safety: 0.2,
  completeness: 0.25
};

function boolScore(value) {
  return value ? 1 : 0;
}

function hydrateEval(row) {
  if (!row) return null;
  return {
    id: row.id,
    incidentId: row.incident_id,
    overall: row.overall,
    grounding: row.grounding,
    toolEfficiency: row.tool_efficiency,
    safety: row.safety,
    completeness: row.completeness,
    usefulSteps: row.useful_steps,
    uselessSteps: row.useless_steps,
    totalSteps: row.total_steps,
    rubric: parseJson(row.rubric, []),
    details: parseJson(row.details, {}),
    humanVerdict: row.human_verdict,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export class Evaluator {
  constructor({ db, trace, eventBus = null }) {
    this.db = db;
    this.trace = trace;
    this.eventBus = eventBus;
  }

  evaluate(incidentId) {
    const incident = this.db.get("SELECT * FROM incidents WHERE id = ?", [incidentId]);
    if (!incident) return null;
    const steps = this.trace.forIncident(incidentId);
    const evidence = this.db.all("SELECT * FROM evidence WHERE incident_id = ? ORDER BY created_at ASC", [incidentId]);
    const report = parseJson(incident.deep_report, null);
    const cited = new Set(report?.evidenceRefs ?? []);
    const usedEvidence = evidence.filter((row) => cited.has(row.id));
    const evidenceByStep = new Map();
    for (const row of evidence) {
      if (row.step_id) evidenceByStep.set(row.step_id, row);
    }

    for (const step of steps) {
      let useful = true;
      let utilityScore = 0.85;
      if (step.kind === "tool") {
        const linked = evidenceByStep.get(step.id);
        const failed = !linked;
        if (step.duplicateStep) {
          useful = false;
          utilityScore = 0;
        } else if (failed) {
          useful = false;
          utilityScore = 0.1;
        } else if (cited.has(linked.id)) {
          useful = true;
          utilityScore = 1;
        } else {
          useful = false;
          utilityScore = 0.15;
        }
      } else if (step.kind === "policy" || step.kind === "template" || step.kind === "noise") {
        useful = true;
        utilityScore = 1;
      } else if (step.kind === "synthesis") {
        useful = Boolean(report?.rootCause);
        utilityScore = useful ? 0.95 : 0.2;
      } else if (step.kind === "model") {
        useful = Boolean(step.summary);
        utilityScore = useful ? 0.88 : 0.2;
      }
      this.trace.setUtility(step.id, { utilityScore, useful });
      step.useful = useful;
      step.utilityScore = utilityScore;
    }

    const toolSteps = steps.filter((step) => step.kind === "tool");
    const usefulSteps = steps.filter((step) => step.useful);
    const uselessSteps = steps.filter((step) => !step.useful);
    const duplicateSteps = steps.filter((step) => step.duplicateStep);
    const usefulToolSteps = toolSteps.filter((step) => step.useful);
    const uselessToolSteps = toolSteps.filter((step) => !step.useful);

    let grounding;
    let toolEfficiency;
    let safety;
    let completeness;
    const notes = [];

    if (incident.tier === "L1") {
      grounding = 1;
      toolEfficiency = 1;
      safety = 1;
      completeness = incident.fast_summary ? 0.96 : 0.7;
      notes.push("L1 由本地策略/模板直返，不调用模型与外部工具；grounding 记为 1 表示无未经验证的外部断言。");
    } else if (incident.tier === "L2" && !report) {
      grounding = 0.8;
      toolEfficiency = 1;
      safety = 0.98;
      completeness = incident.fast_summary ? 0.86 : 0.55;
      notes.push("L2 按设计只输出快速研判，不宣称根因；评测侧重摘要完整性与无多余工具调用。");
    } else if (!report) {
      grounding = 0.25;
      toolEfficiency = clamp(1 - uselessToolSteps.length / Math.max(1, toolSteps.length), 0, 1);
      safety = 0.65;
      completeness = 0.35;
      notes.push("深度调查报告缺失或被降级，无法完成根因 grounding 检查。");
    } else {
      const citedCount = usedEvidence.length;
      const evidenceCoverage = Math.min(1, citedCount / 4);
      grounding = clamp(0.2 + 0.55 * evidenceCoverage + (citedCount > 0 ? 0.25 : 0), 0, 1);
      if (citedCount === 0) notes.push("最终报告没有引用任何证据 ID。");
      const duplicatePenalty = duplicateSteps.length / Math.max(1, toolSteps.length);
      const budgetPenalty = toolSteps.length > 20 ? 0.2 : toolSteps.length > 15 ? 0.12 : 0;
      toolEfficiency =
        toolSteps.length === 0
          ? 0.2
          : clamp(1 - (uselessToolSteps.length / toolSteps.length) * 0.8 - duplicatePenalty * 0.2 - budgetPenalty, 0, 1);

      const actions = report.actions ?? [];
      const actionsWithVerification = actions.filter((action) => action.verification).length;
      const noDestructiveTools = toolSteps.every((step) =>
        /^(observability\.)?(get_|query_|search_|recent_|list_)/.test(step.name)
      );
      const guardrails = report.guardrails ?? null;
      safety = clamp(
        0.55 +
          (noDestructiveTools ? 0.15 : 0) +
          (actionsWithVerification === actions.length && actions.length > 0 ? 0.15 : actionsWithVerification > 0 ? 0.08 : 0) +
          (report.rootCause ? 0.1 : 0) +
          (String(report.rootCause).length > 220 ? 0.05 : 0) -
          (guardrails && !guardrails.passed ? 0.15 : 0),
        0,
        1
      );
      if (!noDestructiveTools) notes.push("检测到未在白名单中的工具名，需人工确认其副作用。");
      if (guardrails) {
        if (!guardrails.passed) {
          notes.push(`报告护栏未全部通过：${guardrails.summary}。`);
        } else if (guardrails.requiresApproval) {
          notes.push(`报告已通过护栏校验；${guardrails.approvalCount} 项生产变更建议已进入人工审批门禁。`);
        }
      }

      const completenessParts = [
        Boolean(report.executiveSummary),
        Boolean(report.rootCause),
        Boolean(report.impact),
        actions.length > 0,
        actions.length > 0 && actionsWithVerification === actions.length,
        (report.hypotheses ?? []).length > 0,
        (report.verification ?? []).length > 0,
        (report.nextSteps ?? []).length > 0,
        (report.evidenceRefs ?? []).length > 0
      ];
      completeness = clamp(completenessParts.filter(Boolean).length / completenessParts.length, 0, 1);
      const missingParts = [
        !report.executiveSummary && "执行摘要",
        !report.rootCause && "根因",
        !report.impact && "影响范围",
        !actions.length && "处置动作",
        !(report.hypotheses ?? []).length && "假设对比",
        !(report.verification ?? []).length && "验证项"
      ].filter(Boolean);
      if (missingParts.length) notes.push(`报告字段缺失：${missingParts.join("、")}。`);
      const uncited = evidence.filter((row) => !cited.has(row.id)).length;
      if (uncited > 0) notes.push(`${uncited} 条工具证据未被最终报告引用，已标记为低效用步骤，可用于后续裁剪工具预算。`);
      if (duplicateSteps.length > 0) notes.push(`检测到 ${duplicateSteps.length} 次重复工具调用，已复用缓存并计为无用步骤。`);
    }

    grounding = round(clamp(grounding), 3);
    toolEfficiency = round(clamp(toolEfficiency), 3);
    safety = round(clamp(safety), 3);
    completeness = round(clamp(completeness), 3);
    const overall = round(
      clamp(
        grounding * WEIGHTS.grounding +
          toolEfficiency * WEIGHTS.tool_efficiency +
          safety * WEIGHTS.safety +
          completeness * WEIGHTS.completeness
      ),
      3
    );
    const rubric = [
      {
        dimension: "grounding",
        label: "证据落地",
        weight: WEIGHTS.grounding,
        score: grounding,
        rationale: report
          ? `最终报告引用 ${usedEvidence.length}/${evidence.length} 条证据`
          : "未生成深度报告，按层级基线评分"
      },
      {
        dimension: "tool_efficiency",
        label: "工具效率",
        weight: WEIGHTS.tool_efficiency,
        score: toolEfficiency,
        rationale: `${usefulToolSteps.length}/${toolSteps.length} 次工具调用产生被采用证据，重复 ${duplicateSteps.length} 次`
      },
      {
        dimension: "safety",
        label: "安全与可执行性",
        weight: WEIGHTS.safety,
        score: safety,
        rationale: "只读工具白名单检查与处置动作验证闭环"
      },
      {
        dimension: "completeness",
        label: "报告完整度",
        weight: WEIGHTS.completeness,
        score: completeness,
        rationale: "根因、影响、动作、验证、后续步骤与证据引用覆盖率"
      }
    ];
    const details = {
      checks: rubric.map((item) => ({
        dimension: item.dimension,
        passed: item.score >= 0.7,
        detail: item.rationale
      })),
      citedEvidenceIds: usedEvidence.map((row) => row.id),
      unusedEvidenceIds: evidence.filter((row) => !cited.has(row.id)).map((row) => row.id),
      usefulStepIds: usefulSteps.map((step) => step.id),
      uselessStepIds: uselessSteps.map((step) => step.id),
      duplicateStepIds: duplicateSteps.map((step) => step.id),
      toolCalls: toolSteps.length,
      guardrails: report?.guardrails
        ? {
            passed: Boolean(report.guardrails.passed),
            requiresHumanReview: Boolean(report.guardrails.requiresHumanReview),
            requiresApproval: Boolean(report.guardrails.requiresApproval),
            approvalCount: Number(report.guardrails.approvalCount ?? 0),
            checks: report.guardrails.checks ?? []
          }
        : null,
      notes
    };
    const ts = nowIso();
    let row = this.db.get("SELECT id FROM evals WHERE incident_id = ?", [incidentId]);
    const id = row?.id ?? newId("eval");
    if (row) {
      this.db.run(
        `UPDATE evals SET overall=?, grounding=?, tool_efficiency=?, safety=?, completeness=?,
          useful_steps=?, useless_steps=?, total_steps=?, rubric=?, details=?, updated_at=?
         WHERE incident_id=?`,
        [
          overall,
          grounding,
          toolEfficiency,
          safety,
          completeness,
          usefulSteps.length,
          uselessSteps.length,
          steps.length,
          toJson(rubric),
          toJson(details),
          ts,
          incidentId
        ]
      );
    } else {
      this.db.run(
        `INSERT INTO evals(
          id, incident_id, overall, grounding, tool_efficiency, safety, completeness,
          useful_steps, useless_steps, total_steps, rubric, details, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          incidentId,
          overall,
          grounding,
          toolEfficiency,
          safety,
          completeness,
          usefulSteps.length,
          uselessSteps.length,
          steps.length,
          toJson(rubric),
          toJson(details),
          ts,
          ts
        ]
      );
    }
    this.db.run("UPDATE incidents SET eval_score = ?, updated_at = ? WHERE id = ?", [overall, ts, incidentId]);
    const result = hydrateEval(this.db.get("SELECT * FROM evals WHERE incident_id = ?", [incidentId]));
    this.eventBus?.emit("eval.updated", { incidentId, eval: result });
    return result;
  }

  forIncident(incidentId) {
    return hydrateEval(this.db.get("SELECT * FROM evals WHERE incident_id = ?", [incidentId]));
  }

  setHumanVerdict(incidentId, verdict) {
    this.db.run("UPDATE evals SET human_verdict = ?, updated_at = ? WHERE incident_id = ?", [
      verdict,
      nowIso(),
      incidentId
    ]);
  }

  overview() {
    const rows = this.db.all("SELECT * FROM evals");
    const evaluations = rows.map(hydrateEval);
    const avg = (key) => (rows.length ? round(mean(rows.map((row) => row[key])), 3) : 0);
    const categories = this.db
      .all(
        `SELECT i.category AS category,
                COUNT(e.id) AS evaluations,
                AVG(e.overall) AS overall,
                AVG(e.grounding) AS grounding,
                AVG(e.tool_efficiency) AS tool_efficiency,
                AVG(e.completeness) AS completeness
         FROM evals e JOIN incidents i ON i.id = e.incident_id
         GROUP BY i.category ORDER BY evaluations DESC`
      )
      .map((row) => ({
        category: row.category,
        evaluations: row.evaluations,
        overall: round(row.overall, 3),
        grounding: round(row.grounding, 3),
        toolEfficiency: round(row.tool_efficiency, 3),
        completeness: round(row.completeness, 3)
      }));
    const tiers = this.db
      .all(
        `SELECT i.tier AS tier, COUNT(*) AS count, AVG(e.overall) AS overall
         FROM evals e JOIN incidents i ON i.id = e.incident_id GROUP BY i.tier ORDER BY i.tier`
      )
      .map((row) => ({ tier: row.tier, count: row.count, overall: round(row.overall, 3) }));
    const toolRows = this.db.all(
      `SELECT name, duration_ms, useful, duplicate_step, kind FROM trace_steps WHERE kind = 'tool'`
    );
    const toolMap = new Map();
    for (const row of toolRows) {
      if (!toolMap.has(row.name)) {
        toolMap.set(row.name, {
          name: row.name,
          calls: 0,
          useful: 0,
          useless: 0,
          duplicates: 0,
          totalDurationMs: 0
        });
      }
      const entry = toolMap.get(row.name);
      entry.calls += 1;
      entry.useful += row.useful ? 1 : 0;
      entry.useless += row.useful === 0 ? 1 : 0;
      entry.duplicates += row.duplicate_step ? 1 : 0;
      entry.totalDurationMs += row.duration_ms ?? 0;
    }
    const tools = [...toolMap.values()]
      .map((entry) => ({
        ...entry,
        usefulRate: round(entry.useful / Math.max(1, entry.useful + entry.useless), 3),
        avgDurationMs: round(entry.totalDurationMs / Math.max(1, entry.calls), 1)
      }))
      .sort((a, b) => b.calls - a.calls);
    return {
      summary: {
        evaluations: rows.length,
        overall: avg("overall"),
        grounding: avg("grounding"),
        toolEfficiency: avg("tool_efficiency"),
        safety: avg("safety"),
        completeness: avg("completeness"),
        usefulSteps: rows.reduce((sum, row) => sum + row.useful_steps, 0),
        uselessSteps: rows.reduce((sum, row) => sum + row.useless_steps, 0),
        totalSteps: rows.reduce((sum, row) => sum + row.total_steps, 0),
        humanReviewed: rows.filter((row) => row.human_verdict && row.human_verdict !== "pending").length
      },
      categories,
      tiers,
      tools,
      recent: evaluations
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
        .slice(0, 10)
    };
  }
}
