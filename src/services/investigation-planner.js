import { newId, nowIso, parseJson, toJson, truncate } from "../core/utils.js";

const TASK_BLUEPRINT = [
  ["scope", "界定影响面", "展开故障服务与上下游依赖"],
  ["quantify", "量化异常", "对齐核心指标、链路与异常信号"],
  ["forensics", "关键取证", "检查日志、发布与配置差异"],
  ["verify", "交叉验证", "对照竞争假设，收敛唯一根因"],
  ["guardrail", "安全审查", "校验证据引用并标注需审批动作"]
];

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
    history: parseJson(row.history, []),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function initialTasks(timestamp) {
  return TASK_BLUEPRINT.map(([id, title, detail], index) => ({
    id,
    title,
    detail,
    status: index === 0 ? "running" : "pending",
    evidenceIds: [],
    updatedAt: timestamp
  }));
}

function rawToolName(name) {
  return String(name ?? "").split(".").pop();
}

export class InvestigationPlanner {
  constructor({ db, trace, eventBus = null, incidents = null }) {
    this.db = db;
    this.trace = trace;
    this.eventBus = eventBus;
    this.incidents = incidents;
  }

  get(incidentId) {
    return hydratePlan(this.db.get("SELECT * FROM investigation_plans WHERE incident_id = ?", [incidentId]));
  }

  createPlan({ incident, alert, classification }) {
    if (!incident?.id) return null;
    const existing = this.get(incident.id);
    if (existing) return existing;
    const timestamp = nowIso();
    const plan = {
      incidentId: incident.id,
      runId: newId("run"),
      status: "active",
      tasks: initialTasks(timestamp),
      hypotheses: [],
      checkpoint: {
        phase: "fast_triage",
        lastTool: null,
        lastStepId: null,
        lastEvidenceId: null,
        metricChecks: 0,
        traceChecks: 0,
        logChecks: 0,
        changeChecks: 0,
        updatedAt: timestamp
      },
      budget: {
        maxToolCalls: 18,
        usedToolCalls: 0,
        maxRounds: 7,
        usedRounds: 0
      },
      history: [
        {
          at: timestamp,
          type: "created",
          label: "planner.task-decomposition",
          detail: `将 ${alert?.service ?? incident.service} 的 L3 调查拆解为 ${TASK_BLUEPRINT.length} 个可验证任务`
        }
      ],
      createdAt: timestamp,
      updatedAt: timestamp
    };
    this.save(plan);
    this.trace?.record({
      incidentId: incident.id,
      stage: "plan",
      kind: "plan",
      name: "planner.task-decomposition",
      summary: `规划 ${plan.tasks.length} 个调查任务：拓扑 → 指标 → 取证 → 验证 → 护栏`,
      input: {
        service: alert?.service ?? incident.service,
        category: classification?.category ?? incident.category,
        severity: classification?.severity ?? incident.severity
      },
      output: {
        runId: plan.runId,
        tasks: plan.tasks.map((task) => ({ id: task.id, title: task.title }))
      },
      useful: true,
      utilityScore: 0.95
    });
    this.emit(plan, "plan.created");
    return plan;
  }

  save(plan) {
    const timestamp = nowIso();
    plan.updatedAt = timestamp;
    plan.history = (plan.history ?? []).slice(-30);
    this.db.run(
      `INSERT INTO investigation_plans(
        incident_id, run_id, status, tasks, hypotheses, checkpoint, budget, history, quality, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(incident_id) DO UPDATE SET
        run_id = excluded.run_id,
        status = excluded.status,
        tasks = excluded.tasks,
        hypotheses = excluded.hypotheses,
        checkpoint = excluded.checkpoint,
        budget = excluded.budget,
        history = excluded.history,
        quality = excluded.quality,
        updated_at = excluded.updated_at`,
      [
        plan.incidentId,
        plan.runId,
        plan.status,
        toJson(plan.tasks),
        toJson(plan.hypotheses),
        toJson(plan.checkpoint),
        toJson(plan.budget),
        toJson(plan.history),
        toJson(plan.quality ?? null),
        plan.createdAt,
        plan.updatedAt
      ]
    );
  }

  emit(plan, stage = "plan.updated") {
    this.eventBus?.emit("plan.updated", {
      incidentId: plan.incidentId,
      status: plan.status,
      stage,
      checkpoint: plan.checkpoint,
      completedTasks: plan.tasks.filter((task) => ["completed", "skipped"].includes(task.status)).length,
      totalTasks: plan.tasks.length
    });
  }

  appendHistory(plan, entry) {
    plan.history = [...(plan.history ?? []), { at: nowIso(), ...entry }].slice(-30);
  }

  task(plan, id) {
    return plan.tasks.find((task) => task.id === id);
  }

  startTask(plan, id, detail = null) {
    const task = this.task(plan, id);
    if (!task || task.status !== "pending") return;
    task.status = "running";
    if (detail) task.detail = detail;
    task.updatedAt = nowIso();
  }

  completeTask(plan, id, detail = null, evidenceId = null) {
    const task = this.task(plan, id);
    if (!task || task.status === "completed") return;
    task.status = "completed";
    if (detail) task.detail = detail;
    if (evidenceId && !task.evidenceIds.includes(evidenceId)) task.evidenceIds.push(evidenceId);
    task.evidenceIds = task.evidenceIds.slice(-8);
    task.updatedAt = nowIso();
  }

  applyFastSummary(incidentId, fastSummary) {
    const plan = this.get(incidentId);
    if (!plan) return null;
    const hypotheses = Array.isArray(fastSummary?.hypotheses) ? fastSummary.hypotheses : [];
    if (hypotheses.length) {
      plan.hypotheses = hypotheses.map((name, index) => ({
        id: `h${index + 1}`,
        name: String(name),
        status: "open",
        rationale: "快速研判阶段提出，等待工具证据验证"
      }));
    }
    plan.checkpoint.phase = "deep_context";
    plan.checkpoint.updatedAt = nowIso();
    this.appendHistory(plan, {
      type: "stage",
      label: "fast.triage-complete",
      detail: "快速研判完成，保留初始假设并进入联合取证"
    });
    this.save(plan);
    this.emit(plan, "plan.fast_complete");
    return plan;
  }

  observeTool(incidentId, event) {
    const plan = this.get(incidentId);
    if (!plan) return null;
    const { name, args = {}, stepId = null, evidenceId = null, isError = false, duplicate = false } = event;
    const rawName = rawToolName(name);
    const timestamp = nowIso();
    if (!duplicate) plan.budget.usedToolCalls = Number(plan.budget.usedToolCalls ?? 0) + 1;
    plan.checkpoint.lastTool = rawName;
    plan.checkpoint.lastStepId = stepId;
    plan.checkpoint.lastEvidenceId = evidenceId ?? plan.checkpoint.lastEvidenceId ?? null;
    plan.checkpoint.phase = "deep_investigation";
    plan.checkpoint.updatedAt = timestamp;

    if (!isError && !duplicate) {
      switch (rawName) {
        case "get_neighbors":
          this.completeTask(plan, "scope", `已展开 ${args.service ?? "告警服务"} 上下游拓扑`, evidenceId);
          this.startTask(plan, "quantify", "开始对齐告警服务指标与最慢链路");
          break;
        case "query_metrics":
          plan.checkpoint.metricChecks = Number(plan.checkpoint.metricChecks ?? 0) + 1;
          this.startTask(plan, "quantify", `已读取 ${args.service ?? "服务"} ${args.window ?? "15m"} 指标窗口`);
          if (evidenceId) this.task(plan, "quantify")?.evidenceIds.push(evidenceId);
          break;
        case "get_traces":
          plan.checkpoint.traceChecks = Number(plan.checkpoint.traceChecks ?? 0) + 1;
          this.startTask(plan, "quantify", "已将指标异常与慢 span 对齐");
          if (Number(plan.checkpoint.metricChecks ?? 0) >= 1) {
            this.completeTask(plan, "quantify", "指标与链路已完成对齐，进入关键服务取证", evidenceId);
          } else if (evidenceId) {
            this.task(plan, "quantify")?.evidenceIds.push(evidenceId);
          }
          this.startTask(plan, "forensics", "定位关键服务日志与近期变更");
          break;
        case "search_logs":
          plan.checkpoint.logChecks = Number(plan.checkpoint.logChecks ?? 0) + 1;
          this.startTask(plan, "forensics", `已检索 ${args.service ?? "关键服务"} 异常日志`);
          if (evidenceId) this.task(plan, "forensics")?.evidenceIds.push(evidenceId);
          break;
        case "recent_deploys":
        case "get_config_diff":
          plan.checkpoint.changeChecks = Number(plan.checkpoint.changeChecks ?? 0) + 1;
          this.startTask(plan, "forensics", `已核对 ${args.service ?? "关键服务"} 近期发布与配置`);
          if (evidenceId) this.task(plan, "forensics")?.evidenceIds.push(evidenceId);
          break;
        case "list_services":
          if (this.task(plan, "scope")?.status !== "completed") {
            this.completeTask(plan, "scope", "已完成服务范围盘点", evidenceId);
          }
          break;
        default:
          break;
      }
      if (
        Number(plan.checkpoint.logChecks ?? 0) >= 1 &&
        Number(plan.checkpoint.changeChecks ?? 0) >= 1
      ) {
        this.completeTask(plan, "forensics", "日志、发布与配置已完成交叉比对");
        this.startTask(plan, "verify", "对照竞争假设，收敛唯一根因");
      }
    }

    plan.tasks.forEach((task) => {
      task.evidenceIds = [...new Set(task.evidenceIds ?? [])].slice(-8);
    });
    this.appendHistory(plan, {
      type: isError ? "warning" : duplicate ? "cache" : "tool",
      label: rawName,
      detail: isError
        ? `工具失败：${args.service ?? "未知服务"}`
        : duplicate
          ? "命中缓存，未重复消耗工具预算"
          : `${args.service ?? args.focus ?? "全局"}${evidenceId ? ` · ${evidenceId}` : ""}`
    });
    this.save(plan);
    this.emit(plan, "plan.tool_complete");
    return plan;
  }

  applyReport(incidentId, report) {
    const plan = this.get(incidentId);
    if (!plan) return null;
    if (Array.isArray(report?.hypotheses) && report.hypotheses.length) {
      plan.hypotheses = report.hypotheses.map((item, index) => ({
        id: `h${index + 1}`,
        name: item.name,
        status: item.status ?? "open",
        rationale: item.rationale ?? ""
      }));
    } else if (report?.rootCause && !plan.hypotheses.length) {
      plan.hypotheses = [
        {
          id: "h1",
          name: truncate(report.rootCause, 140),
          status: "supported",
          rationale: "由最终根因报告收敛"
        }
      ];
    }
    this.startTask(plan, "verify", "报告已生成，等待证据与风险护栏校验");
    this.startTask(plan, "guardrail", "检查引用完整性、提示注入与变更风险");
    plan.checkpoint.phase = "guardrail";
    plan.checkpoint.updatedAt = nowIso();
    this.appendHistory(plan, {
      type: "stage",
      label: "synthesis.report",
      detail: `已生成根因报告，保留 ${plan.hypotheses.length} 条假设对照`
    });
    this.save(plan);
    this.emit(plan, "plan.report_ready");
    return plan;
  }

  complete(incidentId, guardrails = null) {
    const plan = this.get(incidentId);
    if (!plan) return null;
    const resolvedElsewhere = !guardrails?.passed;
    for (const task of plan.tasks) {
      if (task.id === "verify") {
        this.completeTask(plan, "verify", guardrails?.passed ? "根因假设已与工具证据交叉验证" : "存在待人工复核项");
      } else if (task.id === "guardrail") {
        this.completeTask(
          plan,
          "guardrail",
          guardrails?.summary ?? "护栏校验完成"
        );
      } else if (["pending", "running"].includes(task.status)) {
        task.status = resolvedElsewhere ? "failed" : "skipped";
        task.detail = resolvedElsewhere ? "等待人工复核后继续" : "报告已收敛，本分支未触发";
        task.updatedAt = nowIso();
      }
    }
    plan.status = guardrails?.requiresHumanReview ? "awaiting_review" : "completed";
    plan.checkpoint.phase = plan.status;
    plan.checkpoint.finishedAt = nowIso();
    plan.checkpoint.updatedAt = plan.checkpoint.finishedAt;
    plan.quality = {
      passed: Boolean(guardrails?.passed),
      requiresHumanReview: Boolean(guardrails?.requiresHumanReview),
      requiresApproval: Boolean(guardrails?.requiresApproval),
      approvalCount: Number(guardrails?.approvalCount ?? 0)
    };
    this.appendHistory(plan, {
      type: guardrails?.passed ? "completed" : "warning",
      label: "verifier.guardrails",
      detail: guardrails?.summary ?? "调查完成"
    });
    this.save(plan);
    this.emit(plan, "plan.completed");
    return plan;
  }

  fail(incidentId, error) {
    const plan = this.get(incidentId);
    if (!plan) return null;
    const active = plan.tasks.find((task) => task.status === "running");
    if (active) {
      active.status = "failed";
      active.detail = `执行失败：${truncate(error?.message ?? error, 100)}`;
      active.updatedAt = nowIso();
    }
    plan.status = "failed";
    plan.checkpoint.phase = "deep_failed";
    plan.checkpoint.updatedAt = nowIso();
    this.appendHistory(plan, {
      type: "warning",
      label: "investigation.failed",
      detail: truncate(error?.message ?? error, 180)
    });
    this.save(plan);
    this.emit(plan, "plan.failed");
    return plan;
  }

  markRecovered(incidentId, detail = {}) {
    const plan = this.get(incidentId);
    if (!plan) return null;
    plan.status = "active";
    plan.checkpoint.phase = "recovered";
    plan.checkpoint.recoveredAt = nowIso();
    plan.checkpoint.updatedAt = plan.checkpoint.recoveredAt;
    plan.budget.usedToolCalls = detail.usedToolCalls ?? plan.budget.usedToolCalls ?? 0;
    this.appendHistory(plan, {
      type: "recovery",
      label: "checkpoint.resume",
      detail: `服务重启后恢复调查，保留 ${plan.tasks.filter((task) => task.status === "completed").length} 个已完成任务`
    });
    this.save(plan);
    this.emit(plan, "plan.recovered");
    return plan;
  }

  backfill(incident) {
    if (!incident || incident.tier !== "L3" || this.get(incident.id)) return this.get(incident?.id);
    const timestamp = nowIso();
    const trace = incident.trace ?? [];
    const toolNames = new Set(
      trace.filter((step) => step.kind === "tool").map((step) => rawToolName(step.name))
    );
    const has = (name) => toolNames.has(name);
    const report = incident.deepReport;
    const guardrails = report?.guardrails ?? null;
    const taskState = (completed) => (completed ? "completed" : report ? "skipped" : "pending");
    const tasks = [
      {
        id: "scope",
        title: "界定影响面",
        detail: has("get_neighbors") ? "已展开上下游拓扑" : "未记录拓扑步骤",
        status: taskState(has("get_neighbors")),
        evidenceIds: [],
        updatedAt: incident.updatedAt ?? timestamp
      },
      {
        id: "quantify",
        title: "量化异常",
        detail: has("query_metrics") ? "指标与链路已对齐" : "未记录指标步骤",
        status: taskState(has("query_metrics") && has("get_traces")),
        evidenceIds: [],
        updatedAt: incident.updatedAt ?? timestamp
      },
      {
        id: "forensics",
        title: "关键取证",
        detail: has("search_logs") ? "日志、发布与配置已比对" : "未记录取证步骤",
        status: taskState(has("search_logs") && (has("recent_deploys") || has("get_config_diff"))),
        evidenceIds: [],
        updatedAt: incident.updatedAt ?? timestamp
      },
      {
        id: "verify",
        title: "交叉验证",
        detail: report ? "已生成根因对照" : "等待深度分析",
        status: report ? "completed" : "pending",
        evidenceIds: [],
        updatedAt: incident.updatedAt ?? timestamp
      },
      {
        id: "guardrail",
        title: "安全审查",
        detail: guardrails?.summary ?? (report ? "历史报告未记录护栏步骤" : "等待报告生成"),
        status: guardrails ? "completed" : report ? "skipped" : "pending",
        evidenceIds: [],
        updatedAt: incident.updatedAt ?? timestamp
      }
    ];
    const plan = {
      incidentId: incident.id,
      runId: newId("run"),
      status: report
        ? guardrails?.requiresHumanReview
          ? "awaiting_review"
          : "completed"
        : incident.status === "completed"
          ? "failed"
          : "active",
      tasks,
      hypotheses: (report?.hypotheses ?? []).map((item, index) => ({
        id: `h${index + 1}`,
        name: item.name,
        status: item.status ?? "open",
        rationale: item.rationale ?? ""
      })),
      checkpoint: {
        phase: report ? "completed" : "investigating",
        lastTool: trace.filter((step) => step.kind === "tool").map((step) => rawToolName(step.name)).at(-1) ?? null,
        lastStepId: trace.at(-1)?.id ?? null,
        backfilled: true,
        updatedAt: incident.updatedAt ?? timestamp
      },
      budget: {
        maxToolCalls: 18,
        usedToolCalls: trace.filter((step) => step.kind === "tool").length,
        maxRounds: 7,
        usedRounds: trace.filter((step) => step.kind === "model").length
      },
      history: [
        {
          at: timestamp,
          type: "backfill",
          label: "planner.backfill",
          detail: "从已有执行轨迹重建调查计划视图"
        }
      ],
      createdAt: incident.createdAt ?? timestamp,
      updatedAt: timestamp
    };
    this.save(plan);
    return plan;
  }

  backfillMissing() {
    if (!this.incidents) return 0;
    const rows = this.db.all(
      `SELECT i.id FROM incidents i
       LEFT JOIN investigation_plans p ON p.incident_id = i.id
       WHERE i.tier = 'L3' AND p.incident_id IS NULL`
    );
    let count = 0;
    for (const row of rows) {
      const incident = this.incidents.get(row.id);
      if (incident) {
        this.backfill(incident);
        count += 1;
      }
    }
    return count;
  }
}
