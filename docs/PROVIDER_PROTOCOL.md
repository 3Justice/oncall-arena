# Provider 协议与本地 Agent 接入

OncallArena 支持三种 Provider：

1. `rule`：离线确定性基线；
2. `openai`：任何 OpenAI-compatible `/chat/completions` 服务；
3. `webhook`：外部或本地 Agent，遵循 `oncallarena.agent.v1` 协议。

本文重点说明 Webhook 协议，并给出本地模型配置方式。

## 1. OpenAI-compatible 配置

### 环境变量

```bash
ONCALL_PROVIDER=openai
ONCALL_LLM_BASE_URL=http://127.0.0.1:11434/v1
ONCALL_LLM_API_KEY=optional-secret
ONCALL_FAST_MODEL=qwen2.5:7b-instruct
ONCALL_DEEP_MODEL=qwen2.5:14b-instruct
ONCALL_LLM_INPUT_COST_PER_M=0
ONCALL_LLM_OUTPUT_COST_PER_M=0
npm start
```

### 请求约定

运行时会向 `${baseUrl}/chat/completions` 发送标准请求：

```json
{
  "model": "qwen2.5:14b-instruct",
  "messages": [
    { "role": "system", "content": "..." },
    { "role": "user", "content": "..." }
  ],
  "temperature": 0.1,
  "tools": [
    {
      "type": "function",
      "function": {
        "name": "observability__query_metrics",
        "description": "Query latency, error rate, resource and queue metrics for a service.",
        "parameters": { "type": "object", "properties": {} }
      }
    },
    {
      "type": "function",
      "function": {
        "name": "submit_report",
        "description": "Submit the final structured root-cause report.",
        "parameters": { "type": "object", "properties": {} }
      }
    }
  ],
  "tool_choice": "auto"
}
```

快速阶段不提供 tools，要求模型直接输出严格 JSON；深度阶段最多运行 `maxRounds` 轮工具决策，最终需要调用 `submit_report`。

### 本地模型示例

**Ollama**

```bash
ollama serve
ollama pull qwen2.5:14b-instruct

ONCALL_PROVIDER=openai \
ONCALL_LLM_BASE_URL=http://127.0.0.1:11434/v1 \
ONCALL_FAST_MODEL=qwen2.5:7b-instruct \
ONCALL_DEEP_MODEL=qwen2.5:14b-instruct \
npm start
```

**vLLM**

```bash
ONCALL_PROVIDER=openai \
ONCALL_LLM_BASE_URL=http://127.0.0.1:8000/v1 \
ONCALL_FAST_MODEL=Qwen/Qwen2.5-7B-Instruct \
ONCALL_DEEP_MODEL=Qwen/Qwen2.5-32B-Instruct \
npm start
```

**LiteLLM Proxy** 与 OpenAI 官方端点同理，只需替换 Base URL、模型名和 `ONCALL_LLM_API_KEY`。

> API Key 只从环境变量读取。工作台设置里可以保存 Base URL 与模型名，但不会保存密钥。

## 2. Webhook Agent 协议：`oncallarena.agent.v1`

启用方式：

```bash
ONCALL_PROVIDER=webhook
ONCALL_AGENT_WEBHOOK_URL=http://127.0.0.1:9000/agent
ONCALL_AGENT_WEBHOOK_TOKEN=optional-bearer-token
npm start
```

可选环境变量 `ONCALL_AGENT_WEBHOOK_TOKEN` 会作为 `Authorization: Bearer <token>` 发送。

### 2.1 快速阶段

请求：

```json
{
  "stage": "fast",
  "incident": {
    "id": "inc_...",
    "title": "CheckoutP99LatencyHigh",
    "service": "checkout-api",
    "severity": "critical",
    "tier": "L3"
  },
  "alert": {
    "source": "prometheus",
    "service": "checkout-api",
    "alertname": "CheckoutP99LatencyHigh",
    "severity": "critical",
    "message": "checkout-api p99 latency is 2.45s ...",
    "labels": { "env": "prod", "team": "checkout" }
  },
  "classification": {
    "category": "latency",
    "label": "延迟 / 性能",
    "severity": "critical",
    "confidence": 0.84
  },
  "policy": {
    "tier": "L3",
    "action": "deep",
    "reasons": ["critical 严重级别", "..."]
  }
}
```

响应可以是直接摘要，也可以包在 `summary` 中：

```json
{
  "provider": "local-agent",
  "model": "my-agent-v1",
  "summary": {
    "title": "checkout-api 快速研判",
    "summary": "p99 显著升高，优先检查下游数据库与最近发布；根因仍待工具验证。",
    "highlights": ["p99 2.45s", "深度调查中"],
    "hypotheses": ["下游慢查询", "发布回归"],
    "confidence": 0.72
  }
}
```

### 2.2 深度阶段：工具调用循环

每次 POST 的顶层结构：

```json
{
  "stage": "deep",
  "protocol": "oncallarena.agent.v1",
  "round": 0,
  "incident": { "id": "inc_...", "service": "checkout-api" },
  "alert": { "alertname": "CheckoutP99LatencyHigh" },
  "classification": { "category": "latency", "severity": "critical" },
  "policy": { "tier": "L3", "action": "deep" },
  "context": {
    "topology": {
      "upstream": ["edge-gateway"],
      "downstream": ["order-service", "payment-service", "cache-redis"],
      "nodes": [],
      "edges": []
    },
    "knowledge": {
      "skills": [
        {
          "id": "slow-query-triage",
          "title": "Slow Query Triage",
          "evidenceId": "ev_..."
        }
      ],
      "wiki": []
    }
  },
  "tools": [
    {
      "name": "observability.get_neighbors",
      "description": "Get upstream callers and downstream dependencies around a service.",
      "inputSchema": {
        "type": "object",
        "properties": {
          "service": { "type": "string" },
          "depth": { "type": "integer", "minimum": 1, "maximum": 3 }
        },
        "required": ["service"]
      }
    }
  ],
  "history": []
}
```

后续轮次的 `history` 会包含此前请求的工具调用与结果：

```json
[
  {
    "round": 0,
    "tool_calls": [
      { "name": "get_neighbors", "args": { "service": "checkout-api", "depth": 3 } }
    ],
    "tool_results": [
      {
        "name": "observability.get_neighbors",
        "is_error": false,
        "evidence_id": "ev_abc123",
        "data": { "...": "..." }
      }
    ]
  }
]
```

`tool_results[].evidence_id` 是后续最终报告唯一可以引用的真实证据标识。工具调用失败时 `evidence_id` 为 `null`。

#### 响应 A：请求运行时调用工具

```json
{
  "note": "先看上下游，再查最可疑依赖的指标",
  "tool_calls": [
    {
      "name": "observability.get_neighbors",
      "args": { "service": "checkout-api", "depth": 3 },
      "purpose": "展开上下游依赖"
    },
    {
      "name": "query_metrics",
      "args": { "service": "checkout-api", "window": "15m" },
      "purpose": "确认告警服务症状"
    }
  ]
}
```

说明：

- 工具名可以使用完整 `observability.xxx`，也可以使用不带命名空间的 `xxx`，运行时会补全；
- 单轮最多请求 8 个工具，总轮数默认最多 6 轮（适配器属性）；
- 运行时执行完工具后，会把结果放入下一轮 `history`；
- 单次深度会话总工具预算仍受运行时上限约束（默认 18）。

#### 响应 B：提交最终报告

```json
{
  "provider": "local-agent",
  "model": "my-agent-v1",
  "final": {
    "executiveSummary": "checkout-api 延迟来自下游 mysql-orders 全表扫描，而非入口发布。",
    "rootCause": "mysql-orders 的订单查询未命中 (user_id, created_at) 复合索引，Using filesort 且 rows_examined≈482k，导致 checkout-api 同步调用 p99 升至 2.45s。",
    "confidence": 0.94,
    "impact": "checkout p99 2.45s，约 18% 请求超过 1s。",
    "evidenceRefs": ["ev_metric_1", "ev_log_2", "ev_trace_3"],
    "hypotheses": [
      {
        "name": "mysql-orders 缺失复合索引",
        "status": "supported",
        "rationale": "执行计划 key=NULL，慢日志显示 rows_examined=482k，trace 中数据库 span 2120ms"
      },
      {
        "name": "checkout-api 发布回归",
        "status": "rejected",
        "rationale": "近 24 小时无相关发布"
      }
    ],
    "actions": [
      {
        "priority": "P0",
        "action": "低峰期使用 online DDL 为 orders(user_id, created_at) 增加复合索引",
        "rationale": "消除全表扫描与 filesort",
        "verification": "EXPLAIN 命中复合索引，checkout-api p99 恢复至 800ms 以内"
      }
    ],
    "verification": [
      "mysql-orders p99 与 CPU 回落至基线",
      "checkout-api p99 恢复 SLO"
    ],
    "nextSteps": [
      "回放近 24 小时慢查询，确认无同类 SQL",
      "将执行计划检查加入发布前 SQL review"
    ]
  }
}
```

也可以直接返回 `{ "report": { ... } }`，或直接返回带 `rootCause` 的报告对象。

#### 报告字段

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `executiveSummary` | 是 | 2–4 句现场摘要与结论方向 |
| `rootCause` | 是 | 具体、可验证的根因，不能只复述告警 |
| `confidence` | 是 | `0–1` 或百分数 |
| `impact` | 建议 | 影响范围与关键数字 |
| `evidenceRefs` | 是 | 只能使用运行期返回的真实 `evidence_id` |
| `hypotheses` | 建议 | `{ name, status, rationale }`，status 可为 `supported / rejected / open` |
| `actions` | 是 | `{ priority: P0/P1/P2, action, rationale, verification }` |
| `verification` | 建议 | 恢复验证项 |
| `nextSteps` | 建议 | 后续防复发动作 |

运行时的 `normalizeReport` 会补全缺失字段、规范优先级与百分比置信度，并过滤不存在的 `evidenceRefs`。未知工具、无效报告或超时都会触发 Rule Agent fallback。

## 3. 最小本地 Agent 示例

下面是一个零依赖的 Node 示例，演示如何接入一个本地 Agent：

```js
import http from "node:http";

async function readJson(req) {
  let raw = "";
  for await (const chunk of req) raw += chunk;
  return JSON.parse(raw || "{}");
}

function send(res, payload) {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

http
  .createServer(async (req, res) => {
    const body = await readJson(req);

    if (body.stage === "fast") {
      return send(res, {
        provider: "my-local-agent",
        model: "demo-v1",
        summary: {
          title: `${body.alert.service} 快速研判`,
          summary: `收到 ${body.alert.alertname}，已归类为 ${body.classification.label}，等待工具取证。`,
          highlights: [`severity=${body.classification.severity}`],
          hypotheses: ["需要进一步定位"],
          confidence: 0.6
        }
      });
    }

    // 第一轮：请求一个只读 MCP 工具
    if (body.round === 0) {
      return send(res, {
        note: "先查看告警服务上下游",
        tool_calls: [
          {
            name: "get_neighbors",
            args: { service: body.alert.service, depth: 3 }
          }
        ]
      });
    }

    // 第二轮：从 history 中读取 evidence_id，提交最终报告
    const result = body.history.at(-1)?.tool_results?.[0];
    if (!result?.evidence_id) {
      return send(res, {
        final: {
          executiveSummary: "工具证据不足，已返回保守结论。",
          rootCause: "暂未获得足够证据确认根因，需要人工复核。",
          confidence: 0.3,
          evidenceRefs: [],
          actions: [
            {
              priority: "P1",
              action: "人工检查服务和依赖状态",
              rationale: "避免在证据不足时误操作",
              verification: "确认根因与影响范围"
            }
          ]
        }
      });
    }

    return send(res, {
      provider: "my-local-agent",
      model: "demo-v1",
      final: {
        executiveSummary: "已通过拓扑工具确认上下游依赖。",
        rootCause: "请在这里接上你自己的诊断逻辑，并引用真实证据。",
        confidence: 0.7,
        impact: "请根据工具结果补充影响范围。",
        evidenceRefs: [result.evidence_id],
        hypotheses: [
          {
            name: "依赖故障",
            status: "open",
            rationale: "拓扑与指标仍需进一步交叉验证"
          }
        ],
        actions: [
          {
            priority: "P0",
            action: "检查最异常的下游依赖",
            rationale: "先确认故障域",
            verification: "下游错误率与延迟恢复基线"
          }
        ],
        verification: ["告警恢复"],
        nextSteps: ["把本次证据沉淀为回归样本"]
      }
    });
  })
  .listen(9000, "127.0.0.1", () => {
    console.log("Local agent listening on http://127.0.0.1:9000/agent");
  });
```

启动方式：

```bash
node local-agent.js

ONCALL_PROVIDER=webhook \
ONCALL_AGENT_WEBHOOK_URL=http://127.0.0.1:9000/agent \
npm start
```

## 4. 失败与回退

以下情况会自动回退 Rule Agent，并在 Incident metadata / Trace 中记录 `fallbackReason`：

- Webhook 非 2xx、超时、连接失败或返回非 JSON；
- 响应既没有 `tool_calls` 也没有最终报告；
- 工具轮数超过限制或单轮请求工具数超过上限；
- OpenAI-compatible 端点错误、响应缺少 `choices[0].message`、快速 JSON 无法解析、深度循环未提交报告。

回退不会丢失已生成的工具证据与 Trace，评测仍会如实记录实际执行的步骤。

## 5. 调试建议

- 先用 `npm run demo` 验证 Rule Agent 与 MCP 本身正常，再切模型 / Webhook；
- 在事件详情页查看每个模型轮次的输入摘要、工具调用、Token 与成本；
- 如果评测分低，优先检查 `evidenceRefs` 是否引用真实 `evidence_id`，以及是否重复调用同一工具；
- Webhook 开发中宁可先返回保守的 `final`，也不要编造无法引用的证据。
