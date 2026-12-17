import { newId, nowIso, truncate } from "../core/utils.js";
import { summarizeToolOutput, toolCallKey } from "../core/trace.js";

export class ToolSession {
  constructor({ db, mcp, trace, incidentId, maxCalls = 18, defaultStage = "deep", onToolComplete = null }) {
    this.db = db;
    this.mcp = mcp;
    this.trace = trace;
    this.incidentId = incidentId;
    this.maxCalls = maxCalls;
    this.defaultStage = defaultStage;
    this.onToolComplete = onToolComplete;
    this.callCount = 0;
    this.cache = new Map();
  }

  listTools() {
    return this.mcp.listTools();
  }

  hasTool(name) {
    return this.mcp.hasTool(name);
  }

  recordModel({ stage, name, summary, input = null, output = null, durationMs = 0, usage = {} }) {
    return this.trace.record({
      incidentId: this.incidentId,
      stage: stage ?? this.defaultStage,
      kind: "model",
      name,
      summary,
      input,
      output,
      durationMs,
      inputTokens: usage.inputTokens ?? usage.prompt_tokens ?? 0,
      outputTokens: usage.outputTokens ?? usage.completion_tokens ?? 0,
      costUsd: usage.costUsd ?? 0
    });
  }

  async call(name, args = {}, options = {}) {
    const stage = options.stage ?? this.defaultStage;
    const purpose = options.purpose ?? "";
    const canonical = toolCallKey(name, args);
    const cached = this.cache.get(canonical);
    if (cached) {
      const step = this.trace.record({
        incidentId: this.incidentId,
        stage,
        kind: "tool",
        name,
        summary: `重复调用已复用缓存结果：${purpose || name}`,
        input: args,
        output: { reusedFromStepId: cached.stepId, evidenceId: cached.evidenceId },
        evidenceIds: cached.evidenceId ? [cached.evidenceId] : [],
        utilityScore: 0,
        useful: false,
        duplicateStep: true,
        durationMs: 0
      });
      this.onToolComplete?.({
        name,
        args,
        stepId: step.id,
        evidenceId: cached.evidenceId,
        isError: Boolean(cached.isError),
        duplicate: true,
        durationMs: 0
      });
      return {
        data: cached.data,
        isError: cached.isError,
        evidenceId: cached.evidenceId,
        stepId: step.id,
        duplicate: true,
        durationMs: 0
      };
    }

    if (this.callCount >= this.maxCalls) {
      const step = this.trace.record({
        incidentId: this.incidentId,
        stage,
        kind: "tool",
        name,
        summary: `工具调用预算耗尽（${this.maxCalls} 次），拒绝继续调用`,
        input: args,
        output: { error: "tool_budget_exhausted" },
        utilityScore: 0,
        useful: false,
        duplicateStep: false,
        durationMs: 0
      });
      return {
        data: { error: `工具调用预算已耗尽（上限 ${this.maxCalls} 次）` },
        isError: true,
        evidenceId: null,
        stepId: step.id,
        duplicate: false,
        durationMs: 0
      };
    }

    this.callCount += 1;
    let result;
    let error = null;
    try {
      result = await this.mcp.callTool(name, args);
      if (result.isError) error = String(result.data?.error ?? result.data?.text ?? "tool returned error");
    } catch (caught) {
      error = caught.message;
      result = { data: { error: error }, isError: true, durationMs: 0, serverId: name.split(".")[0], rawName: name.split(".").slice(1).join(".") };
    }
    const durationMs = result.durationMs ?? 0;
    const summary = error
      ? `${name} 调用失败：${truncate(error, 160)}`
      : summarizeToolOutput(result.rawName ?? name.split(".").pop(), args, result.data);
    const evidenceId = error ? null : newId("ev");
    const step = this.trace.record({
      incidentId: this.incidentId,
      stage,
      kind: "tool",
      name,
      summary: purpose ? `${purpose} · ${summary}` : summary,
      input: args,
      output: error ? { error } : result.data,
      evidenceIds: evidenceId ? [evidenceId] : [],
      durationMs
    });
    if (evidenceId) {
      const service = args.service ?? args.focus ?? result.data?.service ?? null;
      const title = `${name}${service ? ` · ${service}` : ""}`;
      this.db.run(
        `INSERT INTO evidence(
          id, incident_id, step_id, source_type, source_id, title, snippet, payload,
          confidence, used_in_final, created_at
        ) VALUES (?, ?, ?, 'mcp', ?, ?, ?, ?, ?, 0, ?)`,
        [
          evidenceId,
          this.incidentId,
          step.id,
          name,
          title,
          truncate(summary, 520),
          JSON.stringify(result.data ?? null),
          error ? 0.2 : 0.88,
          nowIso()
        ]
      );
    }
    const response = {
      data: result.data,
      isError: Boolean(error),
      evidenceId,
      stepId: step.id,
      duplicate: false,
      durationMs
    };
    this.cache.set(canonical, response);
    this.onToolComplete?.({
      name,
      args,
      stepId: step.id,
      evidenceId,
      isError: Boolean(error),
      duplicate: false,
      durationMs
    });
    return response;
  }

  evidenceIds() {
    return this.db
      .all("SELECT id FROM evidence WHERE incident_id = ? ORDER BY created_at ASC", [this.incidentId])
      .map((row) => row.id);
  }
}
