import test from "node:test";
import assert from "node:assert/strict";
import { OpenAICompatibleProvider } from "../src/agents/openai-provider.js";
import { RuleProvider } from "../src/agents/rule-provider.js";
import { ToolSession } from "../src/agents/tool-session.js";
import { WebhookAgentProvider } from "../src/agents/webhook-provider.js";
import { ProviderRouter } from "../src/agents/provider-router.js";
import { createTestApp } from "./helpers.js";

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(payload)
  };
}

function buildContext(app, incidentId) {
  const incident = app.incidents.get(incidentId);
  return {
    incident,
    alert: incident.alerts[0],
    classification: {
      category: incident.category,
      label: incident.categoryLabel,
      severity: incident.severity,
      confidence: 0.85
    },
    policy: {
      tier: "L3",
      action: "deep",
      reasons: ["provider contract test"]
    },
    topology: { upstream: [], downstream: [], nodes: [], edges: [] },
    knowledge: { skills: [], wiki: [] }
  };
}

test("OpenAI-compatible provider performs fast JSON summary and a tool-calling investigation loop", async () => {
  const { app, cleanup } = await createTestApp();
  try {
    const ingest = await app.gateway.ingestAlert(
      {
        source: "prometheus",
        service: "checkout-api",
        alertname: "CheckoutClientErrorRate",
        severity: "medium",
        message: "checkout-api 4xx rate elevated to 3.2% over 5m.",
        labels: { env: "prod", category: "errors" }
      },
      { waitForDeep: true }
    );
    const context = buildContext(app, ingest.incidentId);
    const requests = [];
    let toolEvidenceId = null;

    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      requests.push({ url, body, authorization: init.headers.Authorization });
      if (!body.tools) {
        return jsonResponse({
          choices: [
            {
              message: {
                role: "assistant",
                content: JSON.stringify({
                  title: "checkout-api 快速研判",
                  summary: "4xx 升高，需要继续确认下游错误率。",
                  highlights: ["4xx 升高"],
                  hypotheses: ["下游依赖异常"],
                  confidence: 0.82
                })
              },
              finish_reason: "stop"
            }
          ],
          usage: { prompt_tokens: 100, completion_tokens: 50 }
        });
      }
      const toolMessages = body.messages.filter((message) => message.role === "tool");
      if (!toolMessages.length) {
        return jsonResponse({
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call-neighbors",
                    type: "function",
                    function: {
                      name: "observability__get_neighbors",
                      arguments: JSON.stringify({ service: "checkout-api", depth: 2 })
                    }
                  }
                ]
              },
              finish_reason: "tool_calls"
            }
          ],
          usage: { prompt_tokens: 120, completion_tokens: 30 }
        });
      }
      const toolPayload = JSON.parse(toolMessages.at(-1).content);
      toolEvidenceId = toolPayload.evidence_id;
      return jsonResponse({
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call-report",
                  type: "function",
                  function: {
                    name: "submit_report",
                    arguments: JSON.stringify({
                      executiveSummary: "checkout-api 的错误来自下游依赖异常。",
                      rootCause: "下游依赖返回错误导致 checkout-api 错误率升高。",
                      confidence: 0.9,
                      impact: "checkout 请求失败率上升。",
                      evidenceRefs: [toolPayload.evidence_id],
                      hypotheses: [
                        {
                          name: "下游依赖异常",
                          status: "supported",
                          rationale: "拓扑工具结果确认依赖关系"
                        }
                      ],
                      actions: [
                        {
                          priority: "P0",
                          action: "检查异常下游并限制故障流量",
                          rationale: "阻止错误继续向入口传播",
                          verification: "checkout-api 错误率恢复到 1% 以下"
                        }
                      ],
                      verification: ["下游错误率回落"],
                      nextSteps: ["补充依赖熔断测试"]
                    })
                  }
                }
              ]
            },
            finish_reason: "tool_calls"
          }
        ],
        usage: { prompt_tokens: 200, completion_tokens: 80 }
      });
    };

    const provider = new OpenAICompatibleProvider({
      baseUrl: "http://llm.test/v1",
      apiKey: "test-key",
      fastModel: "fast-model",
      deepModel: "deep-model",
      inputCostPerM: 2,
      outputCostPerM: 4,
      fetchImpl,
      fallback: new RuleProvider()
    });
    assert.equal(provider.available(), true);

    const fast = await provider.fastSummary(context);
    assert.equal(fast.provider, "openai");
    assert.equal(fast.model, "fast-model");
    assert.equal(fast.summary, "4xx 升高，需要继续确认下游错误率。");
    assert.equal(fast.usage.inputTokens, 100);
    assert.equal(fast.usage.outputTokens, 50);
    assert.ok(fast.usage.costUsd > 0);

    const session = new ToolSession({
      db: app.db,
      mcp: app.mcp,
      trace: app.trace,
      incidentId: ingest.incidentId,
      maxCalls: 5
    });
    const deep = await provider.investigate(context, session);
    assert.equal(deep.provider, "openai");
    assert.equal(deep.model, "deep-model");
    assert.match(deep.report.rootCause, /下游依赖/);
    assert.deepEqual(deep.report.evidenceRefs, [toolEvidenceId]);
    assert.equal(deep.usage.inputTokens, 320);
    assert.equal(deep.usage.outputTokens, 110);
    assert.equal(session.callCount, 1);
    assert.ok(requests.length >= 3);
    assert.ok(requests.every((entry) => entry.authorization === "Bearer test-key"));
  } finally {
    await cleanup();
  }
});

test("providers fall back to the deterministic rule agent when endpoints fail", async () => {
  const { app, cleanup } = await createTestApp();
  try {
    const ingest = await app.gateway.ingestAlert(
      {
        source: "prometheus",
        service: "checkout-api",
        alertname: "CheckoutClientErrorRate",
        severity: "medium",
        message: "checkout-api 4xx rate elevated to 3.2% over 5m.",
        labels: { env: "prod", category: "errors" }
      },
      { waitForDeep: true }
    );
    const context = buildContext(app, ingest.incidentId);
    const brokenFetch = async () => ({ ok: false, status: 503, text: async () => "unavailable" });

    const openai = new OpenAICompatibleProvider({
      baseUrl: "http://broken.test/v1",
      fastModel: "fast",
      deepModel: "deep",
      fetchImpl: brokenFetch,
      fallback: new RuleProvider()
    });
    const fast = await openai.fastSummary(context);
    assert.equal(fast.provider, "rule-fallback");
    assert.match(fast.fallbackReason, /503/);

    const deepSession = new ToolSession({
      db: app.db,
      mcp: app.mcp,
      trace: app.trace,
      incidentId: ingest.incidentId
    });
    const deep = await openai.investigate(context, deepSession);
    assert.equal(deep.provider, "rule-fallback");
    assert.match(deep.report.rootCause, /checkout-api|下游|依赖/);

    const webhook = new WebhookAgentProvider({
      url: "http://broken.test/agent",
      fetchImpl: brokenFetch,
      fallback: new RuleProvider()
    });
    const webhookFast = await webhook.fastSummary(context);
    assert.equal(webhookFast.provider, "rule-fallback");
    assert.match(webhookFast.fallbackReason, /503/);
  } finally {
    await cleanup();
  }
});

test("webhook provider drives tool calls and returns a normalized final report", async () => {
  const { app, cleanup } = await createTestApp();
  try {
    const ingest = await app.gateway.ingestAlert(
      {
        source: "prometheus",
        service: "checkout-api",
        alertname: "CheckoutClientErrorRate",
        severity: "medium",
        message: "checkout-api 4xx rate elevated to 3.2% over 5m.",
        labels: { env: "prod", category: "errors" }
      },
      { waitForDeep: true }
    );
    const context = buildContext(app, ingest.incidentId);
    const requests = [];

    const fetchImpl = async (url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      if (body.stage === "fast") {
        return jsonResponse({
          provider: "local-agent",
          model: "demo-agent",
          summary: {
            title: "外部 Agent 快速研判",
            summary: "checkout-api 4xx 升高。",
            highlights: ["4xx"],
            hypotheses: ["下游异常"],
            confidence: 0.78
          }
        });
      }
      if (body.round === 0) {
        return jsonResponse({
          note: "先查看上下游",
          tool_calls: [
            {
              name: "get_neighbors",
              args: { service: "checkout-api", depth: 2 },
              purpose: "确认上下游依赖"
            }
          ]
        });
      }
      const evidenceId = body.history[0].tool_results[0].evidence_id;
      return jsonResponse({
        provider: "local-agent",
        model: "demo-agent",
        final: {
          executiveSummary: "外部 Agent 已通过拓扑工具确认下游链路。",
          rootCause: "下游依赖错误传播至 checkout-api。",
          confidence: 0.88,
          impact: "checkout 请求错误率上升。",
          evidenceRefs: [evidenceId],
          hypotheses: [{ name: "下游依赖异常", status: "supported", rationale: "拓扑证据" }],
          actions: [
            {
              priority: "P0",
              action: "限制异常依赖流量并检查其错误率",
              rationale: "先阻断错误传播",
              verification: "checkout-api 错误率回落至基线"
            }
          ],
          verification: ["下游错误率恢复"],
          nextSteps: ["补充依赖熔断测试"]
        }
      });
    };

    const provider = new WebhookAgentProvider({
      url: "http://agent.test/run",
      token: "agent-secret",
      fetchImpl,
      fallback: new RuleProvider()
    });
    const fast = await provider.fastSummary(context);
    assert.equal(fast.provider, "local-agent");
    assert.equal(fast.summary, "checkout-api 4xx 升高。");

    const session = new ToolSession({
      db: app.db,
      mcp: app.mcp,
      trace: app.trace,
      incidentId: ingest.incidentId,
      maxCalls: 5
    });
    const result = await provider.investigate(context, session);
    assert.equal(result.provider, "local-agent");
    assert.equal(result.model, "demo-agent");
    assert.match(result.report.rootCause, /checkout-api/);
    assert.equal(result.report.evidenceRefs.length, 1);
    assert.equal(session.callCount, 1);
    assert.equal(requests[0].stage, "fast");
    assert.equal(requests[1].stage, "deep");
    assert.equal(requests[1].protocol, "oncallarena.agent.v1");
  } finally {
    await cleanup();
  }
});

test("provider router selects adapters and explains configuration fallback", async () => {
  const { app, cleanup } = await createTestApp();
  try {
    app.db.setSetting("providerMode", "openai");
    app.db.setSetting("fastModel", "fast");
    app.db.setSetting("deepModel", "deep");
    app.db.setSetting("openaiBaseUrl", "http://127.0.0.1:9999/v1");
    const router = new ProviderRouter({ config: app.config, db: app.db });

    const selected = router.select();
    assert.equal(selected.providerId, "openai");
    assert.equal(selected.model, "deep");
    assert.equal(selected.fallbackReason, null);

    app.db.setSetting("fastModel", "");
    app.db.setSetting("deepModel", "");
    const missing = router.select();
    assert.equal(missing.providerId, "rule");
    assert.match(missing.fallbackReason, /fastModel/);
    assert.equal(router.status().activeProvider, "rule");
  } finally {
    await cleanup();
  }
});
