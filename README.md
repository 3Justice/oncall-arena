# OncallArena

> 一个 local-first 的 On-call Agent 训练场与控制平面：让 Agent 基于真实工具证据完成快速研判与深度根因调查，并用 trace、评测和数据集持续证明它是否真的更会排障。

OncallArena 面向模型 / Agent 应用岗位最关心的几件事：**高频事件治理、工具调用、上下文融合、两阶段推理、可靠性、可观测性和评测闭环**。它不依赖云服务，克隆后一个命令即可运行；内置真实 stdio MCP Server、6 类故障场景和接近 Apple 风格的工作台。

## 界面预览

![OncallArena 运行概览：从 50 条告警到一条可验证根因](docs/screenshots/overview.png)

| 事件详情 · 调查计划与假设收敛 | 事件详情 · 报告护栏与根因判断 |
| --- | --- |
| ![调查计划](docs/screenshots/incident-plan.png) | ![报告护栏与根因判断](docs/screenshots/incident-report.png) |

![评测与数据：离线回归实验、工具表现与分类表现](docs/screenshots/evaluation.png)

> 截图由本地 `npm start` 实际运行生成，回归实验在隔离数据库中执行，不写入当前工作台数据。

## 为什么值得看

- **不是一个“调一次大模型写总结”的 Demo**：完整实现了告警网关、策略路由、异步队列、MCP 工具会话、证据落库、两阶段分析、评测与数据集回流。
- **证据驱动，而不是自由发挥**：每次工具调用都会生成 `evidence_id` 并进入 Trace；最终报告只能引用真实存在的证据，未引用步骤会被自动识别为低效用步骤。
- **成本与并发有边界**：高频重复告警去重、同族告警合并、排队背压、L1 模板直返、L2 快速研判、L3 深度调查，都有明确的本地决策依据。
- **Provider 可替换**：自带离线确定性 Rule Agent；支持 OpenAI-compatible 模型（OpenAI / vLLM / Ollama / LiteLLM）与外部本地 Agent Webhook。
- **有评测，不只看“感觉”**：从证据落地、工具效率、安全约束、报告完整度四个维度评分，并支持人工反馈构建训练集 / 隔离集，导出 JSONL。
- **可恢复的计划与报告护栏**：Planner → Executor → Verifier 拆解调查任务并持久化检查点；报告落库前校验引用完整性、多源交叉、假设纪律、提示注入与变更审批门禁。
- **隔离回归实验**：一条命令或工作台按钮在隔离数据库中重放 5 类故障，校验根因、动作、护栏与计划完成率，沉淀可对比的实验历史。
- **好看且能实时操作**：实时 SSE 巡检工作台、服务拓扑、告警注入、两阶段报告、Trace、评测、模板、知识库、Provider 设置全部可交互。

## 快速开始

要求 **Node.js >= 22.5**，不需要安装任何第三方依赖。

```bash
git clone git@github.com:3Justice/oncall-arena.git
cd oncall-arena
npm start
```

打开 <http://127.0.0.1:4318>。首次启动会自动种入 4 条历史事件和 1 条重复噪声发现，方便直接体验完整工作台。

其它命令：

```bash
npm run demo    # 一次性跑完 6 类故障、40 条告警风暴、评测与数据集
npm run benchmark  # 隔离重放 core-5 故障集，输出通过率、平均评测与护栏 / 计划指标
npm test        # 20 个自动化测试：计划、护栏、恢复、实验、网关、MCP、分析、Provider、噪声、数据集、HTTP API
```

> Node 22 内置的 `node:sqlite` 仍会打印 `ExperimentalWarning`，不影响运行。项目没有 `npm install` 步骤，数据库默认写入 `data/oncall-arena.db`。

## 核心能力

### 1. 高频消息网关

```text
50 条并发重复告警
  → 1 个 Incident
  → 49 次去重
  → 1 次深度 Agent 调查
```

- 基于 `source + service + alertname + severity + entity labels` 生成指纹，在滑动窗口内精确去重。
- 基于 `service + category` 的 `merge_key` 合并同族告警，复用已有会话。
- 同族会话中出现 `critical` 信号时，复用并升级为 L3，而不是新建第二个会话。
- 深度分析队列有并发上限、等待队列上限；达到背压阈值时自动降级为 L2 快速研判。

### 2. 本地策略三层路由

| 层级 | 适用场景 | 执行方式 | 是否调用模型 |
| --- | --- | --- | --- |
| **L1** | 已知噪声、模板命中、重复模式 | 模板 / 本地摘要直接返回 | 否 |
| **L2** | 中低风险、无需多步调查 | 只生成快速研判 | 仅快速摘要 |
| **L3** | `critical`、高风险且适合工具取证的类别 | 先快速研判，再异步深度调查 | 快速 + 深度 |

策略引擎同时考虑：告警级别、类别、模板命中、噪声发现、是否重复/可合并、队列水位。`critical` 可以绕过普通模板直返；如果队列繁忙，则保护系统降级到 L2。

### 3. 两阶段分析

- **阶段一 · 快速研判**：先给出症状、分类、初始假设和处置方向，不冒充已验证根因。
- **阶段二 · 深度调查**：Agent 按持久化计划在预算内调用只读 MCP 工具，沿上下游取证，比较竞争假设，提交带 `evidenceRefs` 的结构化根因报告；最终报告经护栏校验后才落库。

Rule Agent 针对内置 5 类故障能输出确定性的高质量报告；模型 Provider 则通过真实 tool-calling 循环走同一套工具与证据约束。

### 4. MCP · Skill · Wiki · 拓扑联合分析

- `config/mcp.json` 启动真实 **stdio MCP Server**，暴露 7 个只读工具：`get_neighbors`、`query_metrics`、`search_logs`、`get_traces`、`recent_deploys`、`get_config_diff`、`list_services`。
- 分析前根据告警服务、类别和上下游合并检索 `content/skills` 与 `content/wiki`，把 Skill / Wiki 也作为证据注入上下文。
- 工具会话负责：调用预算、重复调用缓存复用、步骤计时、证据写入、失败记录。

### 5. 可观测、可评测、可回流

每条事件都有完整闭环：

```text
Policy → Knowledge / Topology → Tool Calls → Evidence → Fast Summary → Deep Report
       → Trace Step Utility → Eval → Dataset Case → Human Feedback → Train / Quarantine
```

评测维度：

- **证据落地 Grounding 35%**：最终结论是否引用真实证据。
- **工具效率 Tool Efficiency 20%**：多少工具调用真正产生被采用的证据，是否重复或超预算。
- **安全与可执行性 Safety 20%**：只读工具白名单、处置动作是否包含验证方式。
- **报告完整度 Completeness 25%**：摘要、根因、影响、动作、假设、验证、后续步骤是否齐全。

人工可以标记“正确 / 有误 / 待复核”，样本自动进入训练集或隔离集；数据集支持导出 JSONL。

### 6. 噪声自动发现与分类摘要

- 定时扫描近 14 天告警，识别固定时段复现或高频低风险噪声。
- 发现 `daily_recurring` / `high_frequency` 后给出模板直返或批摘要建议。
- 确认、忽略状态会保留，后续扫描不会把已确认项重置。
- 事件完成后自动刷新分类摘要，持续总结每类故障的数量、平均评测分与代表根因。

### 7. 实时巡检工作台

前端是零构建、零外部 CDN 的轻量 SPA，采用中性浅色、系统字体、毛玻璃侧栏、大留白和克制语义色的 Apple 风格：

- 运行概览：KPI、降噪漏斗、告警风暴效果、服务拓扑、巡检系统卡、分类摘要。
- 事件详情：两阶段报告、假设、证据引用、完整 Trace、工具效用、评测环、人工反馈。
- 事件详情新增调查计划卡（任务进度、假设、预算、检查点与历史）和报告护栏面板（7 项检查、审批标记与置信度校准）。
- 评测与数据：离线回归实验与历史基线、工具表现、分类表现、分层评测、数据集审核与 JSONL 导出。
- 噪声与模板：扫描、确认/忽略、模板启停与新建。
- 知识与工具：Skill/Wiki 搜索、文档查看、MCP 工具状态。
- 设置：Provider 切换、队列与降噪阈值、知识热重载。

## 架构

```mermaid
flowchart LR
  subgraph Clients[告警入口与工作台]
    P[Prometheus / Alertmanager]
    API[POST /api/ingest/alerts]
    UI[OncallArena Workbench]
  end

  subgraph Gateway[高频事件网关]
    N[Normalize + Classify]
    D[Dedupe / Merge / Escalate]
    R[Local Policy Router L1 / L2 / L3]
  end

  subgraph Runtime[Agent Runtime]
    Q[Bounded Analysis Queue]
    F[Fast Triage]
    TS[Tool Session]
    AG[Rule / OpenAI-compatible / Webhook Agent]
  end

  subgraph Context[上下文与工具]
    M[MCP Manager]
    OB[Observability MCP Server]
    K[Skill / Wiki Retrieval]
    TP[Service Topology]
  end

  subgraph Loop[证据与评测闭环]
    T[Trace + Evidence]
    E[Evaluator]
    DS[Dataset + Human Feedback]
    DG[Category Digests]
  end

  DB[(SQLite)]
  SSE[SSE Event Bus]

  P --> API --> N --> D --> R
  R -->|L1| TS
  R -->|L2| F
  R -->|L3| F
  R -->|L3| Q --> TS
  TS --> M --> OB
  AG --> TS
  K --> AG
  TP --> AG
  F --> AG
  TS --> T --> E --> DS
  E --> DG
  T --> DB
  DS --> DB
  D --> DB
  E --> SSE --> UI
  UI --> API
```

更完整的决策公式、时序和数据模型见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

参考的开源 Agent 设计（HolmesGPT、LangGraph、OpenAI Agents SDK、PydanticAI、Langfuse、OpenHands）及逐项落地映射见 [docs/AGENT_DESIGN_RESEARCH.md](docs/AGENT_DESIGN_RESEARCH.md)。

## 内置演示场景

| 场景 | 告警入口 | 预期层级 | 关键证据 |
| --- | --- | --- | --- |
| `slow-query` | Checkout p99 飙升 | L3 | `key=NULL`、`Using filesort`、`rows_examined=482k`、Trace span、无发布 |
| `bad-canary` | Payment 5xx 升高 | L3 | v2.18.3 灰度、`timeout_ms 1200→50`、上游 URL 错误、connection refused |
| `retry-storm` | Order 线程池耗尽 | L3 | inventory p99 5.1s、重试 `2→7`、预算 disabled、线程池 128/128 |
| `kafka-poison` | Notification 消费积压 | L3 | offset 18293、attempt 38、DLQ disabled、lag 42,180 |
| `cache-stampede` | Gateway 延迟升高 | L3 | Redis TTL jitter=0、热点 key 24,810 集中过期、命中率 41%、MySQL QPS 放大 |
| `synthetic-noise` | 夜间合成探针 | L1 | 模板直返，零模型调用、零工具调用 |
| `l2-medium` | Checkout 4xx 弱异常 | L2 | 仅快速研判，不启动深度会话 |
| `duplicate-burst` | 40 条并发重复 | L3 | 1 个会话、39 次去重、单次深度调查 |

工作台里的“注入演示告警”可以直接触发这些场景，并实时观察事件、Trace、评测与系统状态变化。

## 接入模型或本地 Agent

默认 `rule` Provider 不需要任何模型即可完整运行。切换方式有两种：

1. 在工作台「设置」中选择 Provider，填写 Base URL / 模型名 / Webhook URL；
2. 用环境变量在启动时指定。API Key / Webhook Token 只从环境变量读取，不进入数据库或前端。

### OpenAI-compatible

适用于 OpenAI、本地 Ollama、vLLM、LiteLLM 或任何实现 `/chat/completions` 的端点：

```bash
ONCALL_PROVIDER=openai \
ONCALL_LLM_BASE_URL=http://127.0.0.1:11434/v1 \
ONCALL_LLM_API_KEY= \
ONCALL_FAST_MODEL=qwen2.5:7b-instruct \
ONCALL_DEEP_MODEL=qwen2.5:14b-instruct \
npm start
```

深度阶段会把 MCP 工具映射为 function tools，模型通过真实 tool calls 取证，最后调用 `submit_report` 提交结构化报告。请求失败或输出不可解析时自动回退到 Rule Agent。

### 外部 / 本地 Agent Webhook

适用于 OpenClaw、LangGraph、自研本地 Agent 等。只需实现一个 JSON 协议端点：

```bash
ONCALL_PROVIDER=webhook \
ONCALL_AGENT_WEBHOOK_URL=http://127.0.0.1:9000/agent \
ONCALL_AGENT_WEBHOOK_TOKEN=optional-token \
npm start
```

协议请求包含 `stage`、`incident`、`context`、`tools`、`history`；响应返回 `tool_calls` 请求运行时执行 MCP 工具，或返回 `final` 报告。完整字段、示例与最小适配器见 [docs/PROVIDER_PROTOCOL.md](docs/PROVIDER_PROTOCOL.md)。

## 配置项

复制 `.env.example` 作为参考；项目本身不加载 `.env` 文件，直接导出环境变量即可。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` / `HOST` | `4318` / `127.0.0.1` | 本地服务监听地址 |
| `ONCALL_DB_PATH` | `data/oncall-arena.db` | SQLite 数据库路径 |
| `ONCALL_RUNTIME_DIR` | `.runtime` | Demo 场景状态目录，同时传给 MCP 子进程 |
| `ONCALL_AUTO_SEED` | `1` | 首次启动是否注入演示数据 |
| `ONCALL_PROVIDER` | `rule` | `rule` / `openai` / `webhook` |
| `ONCALL_LLM_BASE_URL` | `http://127.0.0.1:11434/v1` | OpenAI-compatible Base URL |
| `ONCALL_LLM_API_KEY` | 空 | 仅从环境变量读取 |
| `ONCALL_FAST_MODEL` / `ONCALL_DEEP_MODEL` | 空 | 两阶段模型 |
| `ONCALL_AGENT_WEBHOOK_URL` / `TOKEN` | 空 | 外部 Agent 端点与 Bearer Token |
| `ONCALL_DISABLE_MCP` | `0` | 设为 `1` 时使用进程内回退工具 |
| `ONCALL_DISABLE_MONITOR` | `0` | 设为 `1` 时关闭周期巡检采样 |
| `ONCALL_NOISE_INTERVAL_HOURS` | `24` | 噪声定时扫描间隔 |

工作台设置接口可以调整去重窗口、合并窗口、并发、等待队列上限、噪声阈值、模板关键告警绕过、Provider 模式与端点。

## API 摘要

| 方法与路径 | 用途 |
| --- | --- |
| `GET /api/health` | 健康检查、MCP 与队列状态 |
| `GET /api/overview` | 工作台总览数据 |
| `GET /api/events` | SSE 实时事件流 |
| `POST /api/ingest/alerts` | 注入单条或批量告警；支持 `waitForDeep` / `sync` |
| `GET /api/incidents` / `GET /api/incidents/:id` | 事件列表、筛选与完整详情 |
| `POST /api/incidents/:id/feedback` | 人工判定正确 / 有误 / 待复核 |
| `GET /api/noise` / `POST /api/noise/scan` / `PATCH /api/noise/:id` | 噪声发现、扫描、确认或忽略 |
| `GET /api/templates` / `POST /api/templates` / `PATCH /api/templates/:id` | 模板管理 |
| `GET /api/knowledge` / `GET /api/knowledge/:id` / `POST /api/knowledge/reload` | Skill / Wiki 检索与热重载 |
| `GET /api/evals/overview` | 四维评测与工具 / 分类聚合 |
| `GET /api/experiments` / `GET /api/experiments/:id` / `POST /api/experiments/run` | 隔离回归实验历史与运行基准 |
| `GET /api/dataset` / `PATCH /api/dataset/:id` / `GET /api/dataset/export` | 数据集审核与 JSONL 导出 |
| `GET /api/system/state` / `POST /api/system/heartbeat` | 服务巡检状态与外部心跳 |
| `POST /api/demo/inject` / `POST /api/demo/reset` | 演示注入与场景重置 |
| `GET /api/settings` / `PATCH /api/settings` | 设置与 Provider 状态 |

## 项目结构

```text
oncall-arena/
├── server.js                  # HTTP 服务入口
├── src/
│   ├── app.js                 # 依赖注入与生命周期
│   ├── config.js              # 环境变量与默认设置
│   ├── core/                  # DB、分类、策略、模板、噪声、MCP、Trace、知识库
│   ├── services/              # 网关、分析引擎、队列、评测、数据集、巡检
│   ├── agents/                # Rule / OpenAI-compatible / Webhook / 工具会话
│   ├── http/                  # API、SSE、静态资源与安全头
│   └── demo/                  # 6 类故障场景与可观测数据模型
├── mcp-servers/               # 真实 stdio MCP Server
├── content/                   # Skill 与 Wiki 知识文档
├── config/                    # 拓扑与 MCP 配置
├── public/                    # Apple 风格零构建前端
├── tests/                     # node:test 自动化测试
├── scripts/demo.js            # 一键确定性演示
├── scripts/benchmark.js       # core-5 离线回归实验 CLI
└── docs/                      # 架构、Provider 协议、Agent 设计参考与界面截图
```

## 设计与安全边界

- 默认只监听 `127.0.0.1`，适合本地演示和个人环境。
- 内置 MCP 工具全部为只读查询；Agent 生成的是处置建议，不直接执行变更。
- 报告必须引用运行期真实 `evidence_id`，无法凭空伪造；危险或未知工具名会被安全评测标记。
- 报告护栏会标记悬空引用、提示注入与高风险变更；涉及生产变更的行动建议必须人工审批，系统不会自动执行。
- API Key 与 Webhook Token 只从环境变量读取，不写入 SQLite 或前端。
- HTTP 服务设置了 CSP、`X-Frame-Options: DENY`、`nosniff`、请求体大小限制与静态路径穿越保护。
- 项目零第三方依赖，前端不使用外部 CDN、字体或远程脚本。

## 从演示走向真实环境

当前内置的可观测数据由确定性场景模拟，便于评测可复现。把项目接入真实环境只需要替换边界适配器：

1. 实现连接 Prometheus / VictoriaMetrics、Loki / ELK、Jaeger / Tempo、部署系统与 CMDB 的 MCP Server；
2. 将生产告警通过 `POST /api/ingest/alerts` 接入；
3. 在 `config/topology.json` 或外部拓扑服务中维护服务依赖；
4. 用真实历史 Incident 替换演示标签，并通过人工反馈沉淀数据集；
5. 对模型 / Agent 版本运行固定回归集，比较根因准确率、证据落地率、工具步数与成本。

这个项目刻意把“分析正确”与“证据可验证”分开衡量：只有能回到具体工具输出、假设和动作的结论，才会得到高评测分。
