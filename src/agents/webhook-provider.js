import { truncate } from "../core/utils.js";
import { normalizeFastSummary, normalizeReport } from "./report.js";

export class WebhookAgentProvider {
  constructor(options = {}) {
    this.id = "webhook";
    this.label = "External / Local Agent Webhook";
    this.url = options.url ?? "";
    this.token = options.token ?? "";
    this.timeoutMs = Number(options.timeoutMs ?? 90000);
    this.maxRounds = Number(options.maxRounds ?? 6);
    this.maxCallsPerRound = Number(options.maxCallsPerRound ?? 8);
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.fallback = options.fallback;
  }

  available() {
    return Boolean(this.url && this.fetchImpl);
  }

  async post(payload) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const headers = { "Content-Type": "application/json" };
      if (this.token) headers.Authorization = `Bearer ${this.token}`;
      const response = await this.fetchImpl(this.url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      const text = await response.text();
      if (!response.ok) throw new Error(`Agent webhook ${response.status}: ${truncate(text, 240)}`);
      try {
        return JSON.parse(text);
      } catch {
        throw new Error("Agent webhook returned invalid JSON");
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async fastSummary(context) {
    try {
      const response = await this.post({
        stage: "fast",
        incident: context.incident,
        alert: context.alert,
        classification: context.classification,
        policy: context.policy
      });
      const candidate = response.summary ?? response.final ?? response;
      if (!candidate) throw new Error("Webhook returned no fast summary");
      return {
        ...normalizeFastSummary(candidate),
        provider: String(response.provider ?? "webhook"),
        model: String(response.model ?? "external-agent"),
        usage: response.usage ?? { inputTokens: 0, outputTokens: 0, costUsd: 0 }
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
    const history = [];
    let lastError = null;
    const allTools = session.listTools();
    try {
      for (let round = 0; round < this.maxRounds; round += 1) {
        const started = performance.now();
        const response = await this.post({
          stage: "deep",
          protocol: "oncallarena.agent.v1",
          round,
          incident: context.incident,
          alert: context.alert,
          classification: context.classification,
          policy: context.policy,
          context: {
            topology: context.topology,
            knowledge: context.knowledge
          },
          tools: allTools.map((tool) => ({
            name: tool.qualifiedName,
            description: tool.description,
            inputSchema: tool.inputSchema
          })),
          history
        });

        const requestedCalls = Array.isArray(response.tool_calls) ? response.tool_calls : [];
        const finalCandidate =
          response.final ?? response.report ?? (response.rootCause || response.root_cause ? response : null);
        session.recordModel({
          stage: "deep",
          name: "webhook.agent",
          summary:
            response.note ??
            (requestedCalls.length
              ? `第 ${round + 1} 轮请求 ${requestedCalls.map((call) => call.name).join("、")}`
              : `第 ${round + 1} 轮返回最终报告`),
          input: { round, historyLength: history.length },
          output: {
            toolCalls: requestedCalls.map((call) => ({ name: call.name, args: call.args ?? call.arguments })),
            hasFinal: Boolean(finalCandidate)
          },
          durationMs: Math.round(performance.now() - started),
          usage: response.usage ?? {}
        });

        if (finalCandidate) {
          const report = normalizeReport(finalCandidate, {
            availableEvidenceIds: session.evidenceIds(),
            metadata: { via: "webhook" }
          });
          return {
            report,
            provider: String(response.provider ?? "webhook"),
            model: String(response.model ?? "external-agent"),
            usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }
          };
        }

        if (!requestedCalls.length) {
          throw new Error("Webhook response must include tool_calls or final");
        }
        if (requestedCalls.length > this.maxCallsPerRound) {
          throw new Error(`Webhook requested ${requestedCalls.length} tools in one round (max ${this.maxCallsPerRound})`);
        }
        const roundResults = [];
        for (const call of requestedCalls) {
          const requestedName = String(call.name ?? call.tool ?? "");
          const qualifiedName = session.hasTool(requestedName)
            ? requestedName
            : session.hasTool(`observability.${requestedName}`)
              ? `observability.${requestedName}`
              : requestedName;
          if (!session.hasTool(qualifiedName)) {
            roundResults.push({
              name: requestedName,
              is_error: true,
              error: `Tool not found: ${requestedName}`,
              evidence_id: null
            });
            continue;
          }
          const result = await session.call(
            qualifiedName,
            call.args ?? call.arguments ?? {},
            {
              purpose: call.purpose ?? `外部 Agent 第 ${round + 1} 轮决策`,
              stage: "deep"
            }
          );
          roundResults.push({
            name: qualifiedName,
            is_error: result.isError,
            evidence_id: result.evidenceId,
            data: result.data
          });
        }
        history.push({ round, tool_calls: requestedCalls, tool_results: roundResults });
      }
      throw new Error(`Webhook agent did not return a final report in ${this.maxRounds} rounds`);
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
