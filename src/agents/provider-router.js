import { OpenAICompatibleProvider } from "./openai-provider.js";
import { RuleProvider } from "./rule-provider.js";
import { WebhookAgentProvider } from "./webhook-provider.js";

function resolveUrl(value) {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol)) return null;
    return url.toString().replace(/\/$/, "");
  } catch {
    return null;
  }
}

export class ProviderRouter {
  constructor({ config, db }) {
    this.config = config;
    this.db = db;
    this.rule = new RuleProvider();
  }

  select(settings = this.db.getSettings()) {
    const envMode = this.config.provider.mode && this.config.provider.mode !== "rule"
      ? this.config.provider.mode
      : null;
    const requestedMode = envMode ?? settings.providerMode ?? this.config.provider.mode ?? "rule";
    const fastModel = settings.fastModel || this.config.provider.fastModel || "";
    const deepModel = settings.deepModel || this.config.provider.deepModel || fastModel;
    const baseUrl = resolveUrl(settings.openaiBaseUrl || this.config.provider.baseUrl || "");
    const webhookUrl = resolveUrl(settings.webhookUrl || this.config.provider.webhookUrl || "");

    if (requestedMode === "openai") {
      const provider = new OpenAICompatibleProvider({
        baseUrl,
        apiKey: this.config.provider.apiKey,
        fastModel,
        deepModel,
        inputCostPerM: this.config.provider.inputCostPerM,
        outputCostPerM: this.config.provider.outputCostPerM,
        fallback: this.rule
      });
      if (provider.available()) {
        return {
          requestedMode,
          providerId: "openai",
          model: deepModel,
          fast: provider,
          deep: provider,
          fallbackReason: null
        };
      }
      return {
        requestedMode,
        providerId: "rule",
        model: "deterministic-rules",
        fast: this.rule,
        deep: this.rule,
        fallbackReason: !baseUrl
          ? "未配置合法的 OpenAI-compatible endpoint"
          : "未同时配置 fastModel 与 deepModel"
      };
    }

    if (requestedMode === "webhook") {
      const provider = new WebhookAgentProvider({
        url: webhookUrl,
        token: this.config.provider.webhookToken,
        fallback: this.rule
      });
      if (provider.available()) {
        return {
          requestedMode,
          providerId: "webhook",
          model: "external-agent",
          fast: provider,
          deep: provider,
          fallbackReason: null
        };
      }
      return {
        requestedMode,
        providerId: "rule",
        model: "deterministic-rules",
        fast: this.rule,
        deep: this.rule,
        fallbackReason: "未配置合法的 Agent webhook URL"
      };
    }

    return {
      requestedMode: "rule",
      providerId: "rule",
      model: "deterministic-rules",
      fast: this.rule,
      deep: this.rule,
      fallbackReason: null
    };
  }

  async fastSummary(context, settings) {
    const selection = this.select(settings ?? this.db.getSettings());
    const result = await selection.fast.fastSummary(context);
    return {
      ...result,
      requestedMode: selection.requestedMode,
      selectionFallbackReason: selection.fallbackReason
    };
  }

  async investigate(context, session, settings) {
    const selection = this.select(settings ?? this.db.getSettings());
    const result = await selection.deep.investigate(context, session);
    return {
      ...result,
      requestedMode: selection.requestedMode,
      selectionFallbackReason: selection.fallbackReason
    };
  }

  status(settings = this.db.getSettings()) {
    const selection = this.select(settings);
    const fastModel = settings.fastModel || this.config.provider.fastModel || "";
    const deepModel = settings.deepModel || this.config.provider.deepModel || fastModel;
    const baseUrl = settings.openaiBaseUrl || this.config.provider.baseUrl || "";
    const webhookUrl = settings.webhookUrl || this.config.provider.webhookUrl || "";
    return {
      requestedMode: selection.requestedMode,
      activeProvider: selection.providerId,
      model: selection.model,
      fallbackReason: selection.fallbackReason,
      adapters: [
        {
          id: "rule",
          label: "Deterministic Rule Agent",
          available: true,
          note: "零依赖本地基线；依据真实 MCP 工具返回的证据推理，可离线评测。"
        },
        {
          id: "openai",
          label: "OpenAI-compatible",
          available: Boolean(resolveUrl(baseUrl) && fastModel && deepModel),
          endpoint: baseUrl || "未配置",
          fastModel: fastModel || "未配置",
          deepModel: deepModel || "未配置",
          apiKeyConfigured: Boolean(this.config.provider.apiKey),
          note: "适用于 OpenAI、vLLM、Ollama、LiteLLM 等 /chat/completions 兼容端点。API Key 仅从环境变量读取。"
        },
        {
          id: "webhook",
          label: "External / Local Agent Webhook",
          available: Boolean(resolveUrl(webhookUrl)),
          endpoint: webhookUrl || "未配置",
          tokenConfigured: Boolean(this.config.provider.webhookToken),
          note: "适用于 OpenClaw、LangGraph、自研本地 Agent 等；遵循 oncallarena.agent.v1 的 tool_calls / final 协议。"
        }
      ]
    };
  }
}
