import { CATEGORY_LABELS, classifyAlert } from "../core/classifier.js";
import { ToolSession } from "../agents/tool-session.js";
import { ReportGuardrails, summarizeGuardrails } from "../agents/report-guardrails.js";
import { newId, nowIso, parseJson, round, toJson, truncate } from "../core/utils.js";

function mergeMetadata(current, patch) {
  const base = parseJson(current, {}) ?? {};
  return { ...base, ...patch };
}

export class AnalysisEngine {
  constructor({
    db,
    eventBus,
    trace,
    topology,
    knowledge,
    templates,
    mcp,
    providers,
    queue,
    evaluator,
    dataset,
    digests,
    incidents,
    planner = null,
    guardrails = null
  }) {
    this.db = db;
    this.eventBus = eventBus;
    this.trace = trace;
    this.topology = topology;
    this.knowledge = knowledge;
    this.templates = templates;
    this.mcp = mcp;
    this.providers = providers;
    this.queue = queue;
    this.evaluator = evaluator;
    this.dataset = dataset;
    this.digests = digests;
    this.incidents = incidents;
    this.planner = planner;
    this.guardrails = guardrails ?? new ReportGuardrails();
  }

  recordPolicyStep(incidentId, classification, decision, alert) {
    return this.trace.record({
      incidentId,
      stage: "policy",
      kind: "policy",
      name: "policy.l1-l2-l3-router",
      summary: `${decision.tier} · ${decision.action} · ${decision.reasons.join("；")}`,
      input: {
        service: alert.service,
        alertname: alert.alertname,
        severity: classification.severity,
        category: classification.category
      },
      output: {
        tier: decision.tier,
        action: decision.action,
        reasons: decision.reasons,
        templateId: decision.templateId
      }
    });
  }

  async handleL1({ incident, alert, classification, decision, template, noiseFinding }) {
    this.recordPolicyStep(incident.id, classification, decision, alert);
    const started = performance.now();
    let title = "模板直返";
    let summary = "";
    let suggestedActions = [];
    let source = decision.action;
    if (decision.action === "template" && template) {
      title = template.responseTitle;
      summary = template.responseBody;
      suggestedActions = template.suggestedActions;
      this.templates.recordHit(template.id);
      this.trace.record({
        incidentId: incident.id,
        stage: "triage",
        kind: "template",
        name: `template.${template.id}`,
        summary: `命中模板「${template.name}」：本地直返，不调用模型或 Agent`,
        input: { alertname: alert.alertname, service: alert.service },
        output: { title, summary, suggestedActions },
        useful: true,
        utilityScore: 1,
        durationMs: Math.round(performance.now() - started)
      });
    } else {
      title = "已识别噪声 / 重复信号";
      summary =
        noiseFinding?.summary ??
        `${alert.service} 的 ${alert.alertname} 命中本地降噪策略：已观测 ${noiseFinding?.daysSeen ?? 1} 天 / ${
          noiseFinding?.occurrences ?? 1
        } 次，按模板直接摘要，不开启深度分析。`;
      suggestedActions = ["记录到每日巡检摘要", "若出现 critical 或用户影响则自动绕过模板"];
      this.trace.record({
        incidentId: incident.id,
        stage: "triage",
        kind: "noise",
        name: "noise.fingerprint-suppression",
        summary: `本地噪声策略直返（${noiseFinding?.patternType ?? "local_policy"}）：不调用模型`,
        input: { alertname: alert.alertname, service: alert.service },
        output: { title, summary, finding: noiseFinding ?? null },
        useful: true,
        utilityScore: 1,
        durationMs: Math.round(performance.now() - started)
      });
    }
    const fastSummary = {
      title,
      summary,
      highlights: [`L1 本地直返`, `模板命中 / 零模型调用`],
      hypotheses: [],
      suggestedActions,
      confidence: 0.99,
      source,
      cached: true,
      provider: "local",
      model: source === "template" ? "template-library" : "noise-policy",
      generatedAt: nowIso()
    };
    this.incidents.update(incident.id, {
      tier: "L1",
      status: "completed",
      resolutionStatus: decision.action === "template" ? "template" : "noise",
      policyDecision: decision.action,
      policyReasons: decision.reasons,
      fastSummary: toJson(fastSummary),
      completedAt: nowIso(),
      triageLatencyMs: Math.round(performance.now() - started),
      provider: "local",
      model: fastSummary.model,
      metadata: mergeMetadata(incident.metadata, {
        classification: {
          category: classification.category,
          confidence: classification.confidence,
          label: classification.label
        },
        templateId: template?.id ?? null,
        noiseFindingId: noiseFinding?.id ?? null
      })
    });
    this.finalize(incident.id, classification.category);
    return this.incidents.get(incident.id);
  }

  async handleL2({ incident, alert, classification, decision }) {
    this.recordPolicyStep(incident.id, classification, decision, alert);
    const started = performance.now();
    const settings = this.db.getSettings();
    const providerResult = await this.providers.fastSummary(
      {
        incident,
        alert,
        classification,
        policy: decision
      },
      settings
    );
    const currentRow = this.db.get("SELECT tier FROM incidents WHERE id = ?", [incident.id]);
    if (currentRow?.tier === "L3") return this.incidents.get(incident.id);
    const durationMs = Math.round(performance.now() - started);
    this.trace.record({
      incidentId: incident.id,
      stage: "triage",
      kind: "model",
      name: `${providerResult.provider}.fast_summary`,
      summary: providerResult.summary,
      input: { service: alert.service, alertname: alert.alertname, stage: "fast" },
      output: {
        summary: providerResult.summary,
        highlights: providerResult.highlights,
        hypotheses: providerResult.hypotheses
      },
      durationMs,
      inputTokens: providerResult.usage?.inputTokens ?? 0,
      outputTokens: providerResult.usage?.outputTokens ?? 0,
      costUsd: providerResult.usage?.costUsd ?? 0
    });
    const fastSummary = {
      ...providerResult,
      stage: "fast",
      generatedAt: nowIso(),
      durationMs
    };
    const usage = this.trace.usageForIncident(incident.id);
    this.incidents.update(incident.id, {
      tier: "L2",
      status: "completed",
      resolutionStatus: "summarized",
      policyDecision: decision.action,
      policyReasons: decision.reasons,
      fastSummary: toJson(fastSummary),
      completedAt: nowIso(),
      triageLatencyMs: durationMs,
      provider: providerResult.provider,
      model: providerResult.model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      costUsd: usage.costUsd,
      metadata: mergeMetadata(incident.metadata, {
        classification: {
          category: classification.category,
          confidence: classification.confidence,
          label: classification.label
        },
        fallbackReason: providerResult.fallbackReason ?? providerResult.selectionFallbackReason ?? null
      })
    });
    this.finalize(incident.id, classification.category);
    return this.incidents.get(incident.id);
  }

  launchL3({ incident, alert, classification, decision }) {
    this.recordPolicyStep(incident.id, classification, decision, alert);
    this.planner?.createPlan({ incident, alert, classification });
    const fastPromise = this.runL3FastStage(incident.id, alert, classification, decision).catch((error) => {
      const fallback = {
        title: `${alert.service} · 快速研判`,
        summary: `【快速研判】${alert.service} 触发 ${alert.alertname}（${classification.severity}），快速摘要模型不可用，已保留原始告警并继续深度取证。`,
        highlights: ["快速摘要降级", classification.label],
        hypotheses: ["等待深度工具证据"],
        confidence: classification.confidence,
        stage: "fast",
        provider: "local-fallback",
        model: "local-fallback",
        fallbackReason: error.message,
        generatedAt: nowIso()
      };
      this.incidents.update(incident.id, {
        fastSummary: toJson(fallback),
        triageLatencyMs: 0
      });
      return fallback;
    }).then((fastSummary) => {
      this.planner?.applyFastSummary(incident.id, fastSummary);
      return fastSummary;
    });
    const jobPromise = this.queue.enqueue(incident.id, async () => {
      await fastPromise;
      return this.runDeepStage(incident.id, alert, classification, decision);
    });
    return { fastPromise, jobPromise };
  }

  async runL3FastStage(incidentId, alert, classification, decision) {
    const started = performance.now();
    const settings = this.db.getSettings();
    const incident = this.incidents.get(incidentId);
    const providerResult = await this.providers.fastSummary(
      {
        incident,
        alert,
        classification,
        policy: decision
      },
      settings
    );
    const durationMs = Math.round(performance.now() - started);
    this.trace.record({
      incidentId,
      stage: "triage",
      kind: "model",
      name: `${providerResult.provider}.fast_summary`,
      summary: providerResult.summary,
      input: { service: alert.service, alertname: alert.alertname, stage: "fast" },
      output: {
        summary: providerResult.summary,
        highlights: providerResult.highlights,
        hypotheses: providerResult.hypotheses
      },
      durationMs,
      inputTokens: providerResult.usage?.inputTokens ?? 0,
      outputTokens: providerResult.usage?.outputTokens ?? 0,
      costUsd: providerResult.usage?.costUsd ?? 0
    });
    const fastSummary = {
      ...providerResult,
      stage: "fast",
      generatedAt: nowIso(),
      durationMs
    };
    const usage = this.trace.usageForIncident(incidentId);
    const latest = this.db.get("SELECT metadata FROM incidents WHERE id = ?", [incidentId]);
    this.incidents.update(incidentId, {
      tier: "L3",
      status: "investigating",
      resolutionStatus: "investigating",
      policyDecision: decision.action,
      policyReasons: decision.reasons,
      fastSummary: toJson(fastSummary),
      triageLatencyMs: durationMs,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      costUsd: usage.costUsd,
      metadata: mergeMetadata(latest?.metadata, {
        classification: {
          category: classification.category,
          confidence: classification.confidence,
          label: classification.label
        },
        fastProvider: providerResult.provider,
        fastFallbackReason: providerResult.fallbackReason ?? providerResult.selectionFallbackReason ?? null
      })
    });
    this.eventBus?.emit("incident.updated", {
      incidentId,
      status: "investigating",
      tier: "L3",
      stage: "fast_complete"
    });
    return fastSummary;
  }

  async addKnowledgeContext(incidentId, alert, classification) {
    const graph = this.topology.neighbors(alert.service, 2);
    const retrieved = this.knowledge.retrieve({
      alert,
      category: classification.category,
      neighbors: [...(graph.upstream ?? []), ...(graph.downstream ?? [])]
    });
    const attach = (doc) => {
      const existing = this.db.get(
        "SELECT id FROM evidence WHERE incident_id = ? AND source_type = ? AND source_id = ?",
        [incidentId, doc.kind, doc.id]
      );
      if (existing) return { ...doc, evidenceId: existing.id };
      const evidenceId = newId("ev");
      this.db.run(
        `INSERT INTO evidence(
          id, incident_id, step_id, source_type, source_id, title, snippet, payload,
          confidence, used_in_final, created_at
        ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 0.8, 0, ?)`,
        [
          evidenceId,
          incidentId,
          doc.kind,
          doc.id,
          `${doc.kind === "skill" ? "Skill" : "Wiki"} · ${doc.title}`,
          doc.snippet,
          toJson({
            path: doc.path,
            tags: doc.tags,
            services: doc.services,
            categories: doc.categories,
            tools: doc.tools,
            relevance: doc.relevance
          }),
          nowIso()
        ]
      );
      return { ...doc, evidenceId };
    };
    return {
      topology: graph,
      skills: retrieved.skills.map(attach),
      wiki: retrieved.wiki.map(attach)
    };
  }

  async runDeepStage(incidentId, alert, classification, decision) {
    const started = performance.now();
    let incident = this.incidents.get(incidentId);
    if (!incident) return null;
    try {
      this.planner?.createPlan({ incident, alert, classification });
      const settings = this.db.getSettings();
      const knowledge = await this.addKnowledgeContext(incidentId, alert, classification);
      const context = {
        incident,
        alert,
        classification,
        policy: decision,
        topology: knowledge.topology,
        knowledge
      };
      this.trace.record({
        incidentId,
        stage: "context",
        kind: "context",
        name: "context.fuse",
        summary: `上下文融合：上下游 ${(knowledge.topology.upstream?.length ?? 0) + (knowledge.topology.downstream?.length ?? 0)} 个关联服务，${
          knowledge.skills.length
        } 个 Skill，${knowledge.wiki.length} 篇 Wiki`,
        input: { service: alert.service, category: classification.category },
        output: {
          upstream: knowledge.topology.upstream,
          downstream: knowledge.topology.downstream,
          skills: knowledge.skills.map((doc) => ({ id: doc.id, title: doc.title, evidenceId: doc.evidenceId })),
          wiki: knowledge.wiki.map((doc) => ({ id: doc.id, title: doc.title, evidenceId: doc.evidenceId }))
        },
        useful: true,
        utilityScore: 0.9
      });

      const session = new ToolSession({
        db: this.db,
        mcp: this.mcp,
        trace: this.trace,
        incidentId,
        maxCalls: 18,
        defaultStage: "deep",
        onToolComplete: (event) => this.planner?.observeTool(incidentId, event)
      });
      const result = await this.providers.investigate(context, session, settings);
      const evidenceRows = this.db.all(
        "SELECT * FROM evidence WHERE incident_id = ? ORDER BY created_at ASC",
        [incidentId]
      );
      const verification = this.guardrails.verify({
        report: result.report,
        evidence: evidenceRows,
        trace: this.trace.forIncident(incidentId)
      });
      const guardrails = verification.guardrails;
      const report = {
        ...result.report,
        confidence: verification.confidence,
        actions: verification.actions,
        guardrails
      };
      const deepDurationMs = Math.round(performance.now() - started);
      this.trace.record({
        incidentId,
        stage: "deep",
        kind: "synthesis",
        name: `${result.provider}.deep_report`,
        summary: truncate(report.executiveSummary, 320),
        input: {
          provider: result.provider,
          model: result.model,
          evidenceCount: session.evidenceIds().length
        },
        output: {
          rootCause: report.rootCause,
          confidence: report.confidence,
          evidenceRefs: report.evidenceRefs,
          actions: report.actions,
          guardrails: {
            passed: guardrails.passed,
            approvalCount: guardrails.approvalCount,
            requiresHumanReview: guardrails.requiresHumanReview
          }
        },
        evidenceIds: report.evidenceRefs,
        durationMs: deepDurationMs
      });
      this.trace.record({
        incidentId,
        stage: "verify",
        kind: "guardrail",
        name: "verifier.report-guardrails",
        summary: guardrails.summary,
        input: {
          evidenceCount: evidenceRows.length,
          citedCount: report.evidenceRefs?.length ?? 0
        },
        output: {
          passed: guardrails.passed,
          requiresHumanReview: guardrails.requiresHumanReview,
          requiresApproval: guardrails.requiresApproval,
          approvalCount: guardrails.approvalCount,
          checks: guardrails.checks.map((item) => ({
            id: item.id,
            status: item.status,
            detail: item.detail
          }))
        },
        useful: true,
        utilityScore: guardrails.passed ? 1 : 0.6,
        durationMs: 0
      });
      if (report.evidenceRefs?.length) {
        const placeholders = report.evidenceRefs.map(() => "?").join(",");
        this.db.run(`UPDATE evidence SET used_in_final = 1 WHERE incident_id = ? AND id IN (${placeholders})`, [
          incidentId,
          ...report.evidenceRefs
        ]);
      }
      const usage = this.trace.usageForIncident(incidentId);
      const current = this.db.get("SELECT metadata FROM incidents WHERE id = ?", [incidentId]);
      const fallbackReason =
        result.fallbackReason ?? result.selectionFallbackReason ?? report.metadata?.fallbackReason ?? null;
      this.planner?.applyReport(incidentId, report);
      this.planner?.complete(incidentId, guardrails);
      this.incidents.update(incidentId, {
        tier: "L3",
        status: "completed",
        resolutionStatus: "analyzed",
        deepReport: toJson(report),
        rootCause: report.rootCause,
        confidence: report.confidence,
        completedAt: nowIso(),
        deepLatencyMs: deepDurationMs,
        provider: result.provider,
        model: result.model,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        costUsd: usage.costUsd,
        metadata: mergeMetadata(current?.metadata, {
          requestedMode: result.requestedMode ?? null,
          fallbackReason,
          guardrails: summarizeGuardrails(guardrails),
          knowledge: {
            skills: knowledge.skills.map((doc) => doc.id),
            wiki: knowledge.wiki.map((doc) => doc.id)
          },
          toolCalls: session.callCount,
          evidenceCount: session.evidenceIds().length
        })
      });
      this.finalize(incidentId, classification.category);
      return this.incidents.get(incidentId);
    } catch (error) {
      this.planner?.fail(incidentId, error);
      const current = this.db.get("SELECT metadata FROM incidents WHERE id = ?", [incidentId]);
      const usage = this.trace.usageForIncident(incidentId);
      this.incidents.update(incidentId, {
        tier: "L3",
        status: "completed",
        resolutionStatus: "fast_only",
        completedAt: nowIso(),
        deepLatencyMs: Math.round(performance.now() - started),
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        costUsd: usage.costUsd,
        metadata: mergeMetadata(current?.metadata, {
          error: error.message,
          stage: "deep_failed"
        })
      });
      this.trace.record({
        incidentId,
        stage: "deep",
        kind: "synthesis",
        name: "deep.failed",
        summary: `深度分析失败，已降级为快速研判：${truncate(error.message, 200)}`,
        output: { error: error.message },
        useful: false,
        utilityScore: 0
      });
      this.finalize(incidentId, classification.category);
      this.eventBus?.emit("incident.failed", { incidentId, message: error.message });
      return this.incidents.get(incidentId);
    }
  }

  async recoverPending() {
    const pending = this.db.all(
      `SELECT id, status FROM incidents
       WHERE tier = 'L3' AND status IN ('queued', 'investigating')
       ORDER BY created_at ASC`
    );
    let recovered = 0;
    for (const row of pending) {
      const incident = this.incidents.get(row.id);
      const alertRow = incident?.alerts?.[0];
      if (!incident || !alertRow) continue;
      const alert = {
        ...alertRow,
        labels: alertRow.labels ?? {},
        externalId: alertRow.externalId ?? null
      };
      const storedClassification = incident.metadata?.classification;
      const baseClassification = storedClassification?.category
        ? {
            ...classifyAlert(alert),
            ...storedClassification,
            category: storedClassification.category,
            severity: storedClassification.severity ?? incident.severity
          }
        : classifyAlert(alert);
      const decision = {
        tier: "L3",
        action: "deep",
        templateId: null,
        escalate: false,
        reasons: incident.policyReasons?.length
          ? incident.policyReasons
          : ["服务重启后从持久化检查点恢复未完成的深度调查"]
      };
      this.planner?.createPlan({ incident, alert, classification: baseClassification });
      this.planner?.markRecovered(incident.id, {
        usedToolCalls: incident.trace.filter((step) => step.kind === "tool").length
      });
      const recoveredPlan = this.planner?.get(incident.id) ?? incident.plan;
      this.trace.record({
        incidentId: incident.id,
        stage: "recovery",
        kind: "recovery",
        name: "checkpoint.resume",
        summary: `检测到未完成的 ${row.status} 会话，从持久化计划恢复深度调查`,
        input: {
          previousStatus: row.status,
          completedTasks: recoveredPlan?.tasks?.filter((task) => task.status === "completed").length ?? 0
        },
        output: { action: "resume_deep_investigation" },
        useful: true,
        utilityScore: 1
      });
      const current = this.db.get("SELECT metadata FROM incidents WHERE id = ?", [incident.id]);
      this.incidents.update(incident.id, {
        status: "investigating",
        resolutionStatus: "investigating",
        metadata: mergeMetadata(current?.metadata, {
          recoveryCount: Number(parseJson(current?.metadata, {})?.recoveryCount ?? 0) + 1,
          recoveredAt: nowIso()
        })
      });
      const job = this.queue.enqueue(incident.id, async () => {
        if (!incident.fastSummary) {
          const fast = await this.runL3FastStage(incident.id, alert, baseClassification, decision);
          this.planner?.applyFastSummary(incident.id, fast);
        } else if (this.planner?.get(incident.id)?.checkpoint?.phase === "fast_triage") {
          this.planner?.applyFastSummary(incident.id, incident.fastSummary);
        }
        return this.runDeepStage(incident.id, alert, baseClassification, decision);
      });
      job.catch(() => {});
      recovered += 1;
    }
    return recovered;
  }

  finalize(incidentId, category) {
    this.evaluator.evaluate(incidentId);
    this.dataset.createFromIncident(incidentId);
    this.digests.refresh(category);
    const incident = this.incidents.get(incidentId);
    this.eventBus?.emit("incident.updated", {
      incidentId,
      status: incident?.status,
      tier: incident?.tier,
      resolutionStatus: incident?.resolutionStatus
    });
    return incident;
  }
}
