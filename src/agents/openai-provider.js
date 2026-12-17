import { truncate } from "../core/utils.js";
import { extractJsonObject, normalizeFastSummary, normalizeReport } from "./report.js";

function safeFunctionName(qualifiedName) {
  return String(qualifiedName).replace(/[^a-zA-Z0-9_-]/g, "__").slice(0, 64);
}

function parseArguments(value) {
  if (value && typeof value === "object") return value;
  try {
    return JSON.parse(String(value ?? "{}"));
  } catch {
    return {};
  }
}

function toolSchemaFromMcp(tool) {
  return {
    type: "function",
    function: {
      name: safeFunctionName(tool.qualifiedName),
      description: tool.description ?? tool.rawName,
      parameters: tool.inputSchema?.type
        ? tool.inputSchema
        : { type: "object", properties: {}, additionalProperties: true }
    }
  };
}

const SUBMIT_REPORT_TOOL = {
  type: "function",
  function: {
    name: "submit_report",
    description:
      "Submit the final structured root-cause report. Call this once you have enough evidence. Every claim must cite evidence IDs returned by tool calls.",
    parameters: {
      type: "object",
      properties: {
        executiveSummary: { type: "string" },
        rootCause: { type: "string" },
        confidence: { type: "number", minimum: 0, maximum: 1 },
        impact: { type: "string" },
        evidenceRefs: {
          type: "array",
          items: { type: "string" },
          description: "Evidence IDs returned by tool results"
        },
        hypotheses: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              status: { type: "string" },
              rationale: { type: "string" }
            },
            required: ["name", "status", "rationale"]
          }
        },
        actions: {
          type: "array",
          items: {
            type: "object",
            properties: {
              priority: { type: "string", enum: ["P0", "P1", "P2"] },
              action: { type: "string" },
              rationale: { type: "string" },
              verification: { type: "string" }
            },
            required: ["priority", "action", "verification"]
          }
        },
        verification: { type: "array", items: { type: "string" } },
        nextSteps: { type: "array", items: { type: "string" } }
      },
      required: ["executiveSummary", "rootCause", "confidence", "evidenceRefs", "actions"]
    }
  }
};

function compactContext(context) {
  return {
    incident: {
      id: context.incident?.id,
      title: context.incident?.title,
      service: context.incident?.service,
      alertname: context.incident?.alertname,
      severity: context.incident?.severity,
      tier: context.incident?.tier,
      alertCount: context.incident?.alertCount
    },
    alert: context.alert,
    classification: context.classification,
    policy: context.policy,
    topology: {
      upstream: context.topology?.upstream ?? [],
      downstream: context.topology?.downstream ?? [],
      nodes: (context.topology?.nodes ?? []).map((node) => ({
        id: node.id,
        name: node.name,
        observed_health: node.observed_health ?? "unknown"
      }))
    },
    knowledge: [...(context.knowledge?.skills ?? []), ...(context.knowledge?.wiki ?? [])].map((doc) => ({
      id: doc.id,
      evidenceId: doc.evidenceId,
      kind: doc.kind,
      title: doc.title,
      snippet: doc.snippet
    }))
  };
}

export class OpenAICompatibleProvider {
  constructor(options = {}) {
    this.id = "openai";
    this.label = "OpenAI-compatible Provider";
    this.baseUrl = String(options.baseUrl ?? "").replace(/\/$/, "");
    this.apiKey = options.apiKey ?? "";
    this.fastModel = options.fastModel ?? "";
    this.deepModel = options.deepModel ?? this.fastModel;
    this.inputCostPerM = Number(options.inputCostPerM ?? 0);
    this.outputCostPerM = Number(options.outputCostPerM ?? 0);
    this.timeoutMs = Number(options.timeoutMs ?? 60000);
    this.maxRounds = Number(options.maxRounds ?? 7);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.fallback = options.fallback;
  }

  available() {
    return Boolean(this.baseUrl && this.fastModel && this.deepModel && this.fetchImpl);
  }

  costOf(usage = {}) {
    const inputTokens = Number(usage.prompt_tokens ?? usage.input_tokens ?? 0);
    const outputTokens = Number(usage.completion_tokens ?? usage.output_tokens ?? 0);
    return {
      inputTokens,
      outputTokens,
      costUsd:
        (inputTokens / 1_000_000) * this.inputCostPerM +
        (outputTokens / 1_000_000) * this.outputCostPerM
    };
  }

  async chat(messages, { model, tools = null, temperature = 0.1 } = {}) {
    if (!this.baseUrl) throw new Error("OpenAI-compatible base URL is not configured");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const body = {
        model,
        messages,
        temperature
      };
      if (tools?.length) {
        body.tools = tools;
        body.tool_choice = "auto";
      }
      const headers = { "Content-Type": "application/json" };
      if (this.apiKey) headers.Authorization = `Bearer ${this.apiKey}`;
      const response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal
      });
      const text = await response.text();
      if (!response.ok) {
        throw new Error(`LLM endpoint ${response.status}: ${truncate(text, 240)}`);
      }
      let payload;
      try {
        payload = JSON.parse(text);
      } catch {
        throw new Error(`LLM endpoint returned invalid JSON: ${truncate(text, 160)}`);
      }
      const message = payload.choices?.[0]?.message;
      if (!message) throw new Error("LLM response missing choices[0].message");
      return {
        message,
        usage: { ...this.costOf(payload.usage), raw: payload.usage ?? null },
        finishReason: payload.choices?.[0]?.finish_reason ?? null
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async fastSummary(context) {
    try {
      const system = [
        "你是资深 SRE 的快速研判器。只输出严格 JSON，不要 Markdown 代码块。",
        "JSON schema: {\"title\":\"string\",\"summary\":\"string\",\"highlights\":[\"string\"],\"hypotheses\":[\"string\"],\"confidence\":0.0}。",
        "要求：2-4 句中文；不得声称已经验证未调用工具证明的根因；说明症状、类别和下一步。"
      ].join("\n");
      const user = JSON.stringify({
        alert: context.alert,
        classification: context.classification,
        policy: context.policy,
        stage: "fast_triage"
      });
      const { message, usage } = await this.chat(
        [
          { role: "system", content: system },
          { role: "user", content: user }
        ],
        { model: this.fastModel, temperature: 0.1 }
      );
      const parsed = extractJsonObject(message.content ?? "");
      if (!parsed) throw new Error("Fast summary was not valid JSON");
      return {
        ...normalizeFastSummary(parsed),
        provider: "openai",
        model: this.fastModel,
        usage
      };
    } catch (error) {
      const fallback = await this.fallback.fastSummary(context);
      return {
        ...fallback,
        provider: "rule-fallback",
        model: "deterministic-rules",
        fallbackReason: error.message
      };
    }
  }

  async investigate(context, session) {
    const mcpTools = session.listTools();
    const nameMap = new Map();
    const tools = mcpTools.map((tool) => {
      const safe = safeFunctionName(tool.qualifiedName);
      nameMap.set(safe, tool.qualifiedName);
      return toolSchemaFromMcp(tool);
    });
    const availableEvidenceIds = session.evidenceIds();
    const system = [
      "你是 OncallArena 的深度根因调查 Agent。你只能通过提供的只读 MCP 工具获取事实，不得编造证据。",
      "目标：用尽量少的工具调用区分竞争假设，形成可执行、可验证的根因报告。",
      "规则：",
      "1. 先看上下游拓扑和告警服务指标/trace，再针对最可疑依赖取证。",
      "2. 每个根因结论必须引用 tool result 中返回的 evidence_id；evidenceRefs 只能填写真实 evidence_id。",
      "3. 不要把证据不足的地方写成确定事实；区分 supported / rejected / open 假设。",
      "4. 所有操作均为只读诊断；建议必须包含优先级（P0/P1/P2）和验证方式。",
      "5. 收集到足够证据后，立即调用 submit_report 提交中文报告；不要反复调用相同工具。",
      `6. 最多进行 ${this.maxRounds - 1} 轮工具调用，工具预算由运行时强制限制。`
    ].join("\n");
    const user = JSON.stringify({
      ...compactContext(context),
      evidence_ids_so_far: availableEvidenceIds,
      mcp_tools: mcpTools.map((tool) => ({
        name: tool.qualifiedName,
        function: safeFunctionName(tool.qualifiedName),
        description: tool.description
      }))
    });
    const messages = [
      { role: "system", content: system },
      { role: "user", content: user }
    ];
    const totalUsage = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
    let lastError = null;

    try {
      for (let round = 0; round < this.maxRounds; round += 1) {
        const started = performance.now();
        const { message, usage } = await this.chat(messages, {
          model: this.deepModel,
          tools: [...tools, SUBMIT_REPORT_TOOL],
          temperature: 0.1
        });
        totalUsage.inputTokens += usage.inputTokens;
        totalUsage.outputTokens += usage.outputTokens;
        totalUsage.costUsd += usage.costUsd;
        const toolCalls = message.tool_calls ?? [];
        const contentText = typeof message.content === "string" ? message.content : "";
        const roundSummary = toolCalls.length
          ? `第 ${round + 1} 轮决策：调用 ${toolCalls.map((call) => call.function?.name ?? "unknown").join("、")}`
          : `第 ${round + 1} 轮输出：${truncate(contentText || "空响应", 180)}`;
        session.recordModel({
          stage: "deep",
          name: "openai.chat",
          summary: roundSummary,
          input: {
            round: round + 1,
            model: this.deepModel,
            messageCount: messages.length
          },
          output: {
            content: truncate(contentText, 1000),
            toolCalls: toolCalls.map((call) => ({
              name: call.function?.name,
              arguments: truncate(call.function?.arguments ?? "", 500)
            }))
          },
          durationMs: Math.round(performance.now() - started),
          usage
        });

        if (!toolCalls.length && contentText) {
          const parsed = extractJsonObject(contentText);
          if (parsed && (parsed.rootCause || parsed.root_cause || parsed.executiveSummary || parsed.executive_summary)) {
            const report = normalizeReport(parsed, { availableEvidenceIds });
            return {
              report,
              provider: "openai",
              model: this.deepModel,
              usage: totalUsage
            };
          }
          messages.push({ role: "assistant", content: contentText });
          messages.push({
            role: "user",
            content:
              "请调用 submit_report 提交结构化报告；如果已经有结论，rootCause/evidenceRefs/actions 必须完整，evidenceRefs 只能引用已有 evidence_id。"
          });
          continue;
        }

        if (!toolCalls.length) {
          throw new Error("Model returned neither tool calls nor content");
        }

        messages.push({
          role: "assistant",
          content: contentText || null,
          tool_calls: toolCalls
        });
        let submitted = null;
        for (const call of toolCalls) {
          const functionName = call.function?.name ?? "";
          const callId = call.id ?? `call_${round}_${messages.length}`;
          const args = parseArguments(call.function?.arguments);
          if (functionName === "submit_report") {
            submitted = args.report && typeof args.report === "object" ? args.report : args;
            messages.push({
              role: "tool",
              tool_call_id: callId,
              content: JSON.stringify({ ok: true, note: "report accepted" })
            });
            continue;
          }
          const qualifiedName = nameMap.get(functionName) ?? functionName;
          if (!session.hasTool(qualifiedName)) {
            messages.push({
              role: "tool",
              tool_call_id: callId,
              content: JSON.stringify({ is_error: true, error: `Unknown tool: ${functionName}` })
            });
            continue;
          }
          const result = await session.call(qualifiedName, args, {
            purpose: `模型第 ${round + 1} 轮决策`,
            stage: "deep"
          });
          messages.push({
            role: "tool",
            tool_call_id: callId,
            content: truncate(
              JSON.stringify({
                is_error: result.isError,
                evidence_id: result.evidenceId,
                data: result.data
              }),
              18000
            )
          });
        }
        if (submitted) {
          const report = normalizeReport(submitted, { availableEvidenceIds: session.evidenceIds() });
          return {
            report,
            provider: "openai",
            model: this.deepModel,
            usage: totalUsage
          };
        }
      }
      throw new Error(`No final report after ${this.maxRounds} model rounds`);
    } catch (error) {
      lastError = error;
      const fallback = await this.fallback.investigate(context, session);
      return {
        ...fallback,
        provider: "rule-fallback",
        model: "deterministic-rules",
        fallbackReason: lastError.message
      };
    }
  }
}
