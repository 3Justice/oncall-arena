# OncallArena 架构说明

## 1. 设计目标

OncallArena 的定位不是“自动发消息的 Chatbot”，而是一个可本地运行的 **Agent Incident Response Arena 与控制平面**：

- 在高频告警下保持稳定，不让 Agent 成为新的故障源；
- 强制 Agent 用只读工具与结构化知识取证；
- 把每一步的推理、工具调用、证据和成本记录下来；
- 用可重复的指标判断分析质量，并将人工反馈回流为数据集。

非目标：

- 不自动执行重启、回滚、扩缩容等写操作；
- 不绑定某一家模型或某个 Agent 框架；
- 不要求外部数据库、消息队列或云服务，降低演示与评测门槛。

## 2. 组件总览

```mermaid
flowchart TB
  subgraph HTTP[HTTP / UI]
    WS[Workbench SPA]
    API[HTTP API + SSE]
  end

  subgraph Ingest[Ingest]
    GW[Gateway]
    CL[Classifier]
    TP[Template Service]
    NS[Noise Service]
    PE[Policy Engine]
  end

  subgraph Analyze[Analyze]
    Q[Analysis Queue]
    AE[Analysis Engine]
    TSU[Tool Session]
    PR[Provider Router]
    RP[Rule Provider]
    OP[OpenAI-compatible]
    WP[Webhook Agent]
  end

  subgraph Sources[Context]
    MCP[MCP Manager]
    OBS[Observability MCP]
    KS[Knowledge Store]
    TOP[Topology]
  end

  subgraph Feedback[Measure & Improve]
    TR[Trace]
    EV[Evaluator]
    DS[Dataset]
    DG[Category Digests]
    SM[System Monitor]
  end

  DB[(SQLite)]

  WS --> API --> GW
  GW --> CL --> PE
  TP --> PE
  NS --> PE
  PE -->|L1| AE
  PE -->|L2| AE
  PE -->|L3| Q --> AE
  AE --> KS
  AE --> TOP
  AE --> PR --> RP
  PR --> OP
  PR --> WP
  AE --> TSU --> MCP --> OBS
  AE --> TR --> EV --> DS
  AE --> DG
  SM --> DB
  EV --> API
  DS --> API
  GW --> DB
  AE --> DB
  API --> WS
```

应用由 `src/app.js` 统一组装依赖，`server.js` 只负责启动与优雅关闭。所有服务共享同一个 SQLite 连接与事件总线，适合单进程本地部署和确定性测试。

## 3. 告警进入网关后的决策

### 3.1 归一化与分类

`normalizeAlert` 将不同来源的告警整理为统一结构：

```json
{
  "externalId": "alert-123",
  "source": "prometheus",
  "service": "checkout-api",
  "alertname": "CheckoutP99LatencyHigh",
  "severity": "critical",
  "message": "...",
  "labels": { "env": "prod", "team": "checkout" },
  "value": null
}
```

分类器基于告警名、消息与 labels 的多组正则规则评分，将严重级别归一为 `low / medium / high / critical`，并输出 `category`、置信度与命中理由。`labels.category` 提供显式强信号。

### 3.2 指纹、去重与合并

**精确去重指纹**：

```text
sha1(source | service | alertname | normalized_severity | sorted non-entity labels)
```

`team / owner / category / severity / scheduled / probe / signal / description / runbook / dashboard` 不进入实体标签，避免这些展示性字段把同一信号拆成多个指纹。

若同一指纹在 `dedupeWindowMinutes` 内出现：

- 不创建 Incident；
- 不调用 Agent；
- 新增一条 `deduped = 1` 的 Alert；
- 更新原 Incident 的 `alert_count`、`duplicate_count`、`last_seen_at`。

**同族合并键**：

```text
merge_key = service:category
```

若无精确命中，但在 `mergeWindowMinutes` 内存在同 `merge_key` 的未关闭会话：

- 将告警并入现有 Incident；
- 取更高的严重级别；
- 若新信号是 `critical` 且现有会话还不是 L3，则复用原会话并升级到 L3，不创建第二个会话。

### 3.3 背压判断

队列容量判断公式：

```text
queuedDemand = pending + max(0, active - deepConcurrency)
hasDepthCapacity = queuedDemand < maxDeepQueue
```

当 `hasDepthCapacity` 为 false 时，即使告警是 `critical` 也降级到 L2。这样能限制：

- 同时运行的深度 Agent 数；
- 等待中的深度任务数；
- 模型 / 工具调用总量；
- 高频故障期间的开会话数量。

### 3.4 三层策略优先级

`PolicyEngine` 按以下顺序决策：

1. 精确重复 → `deduplicate`，沿用原层级；
2. 同族合并 → `merge`，或 critical 时 `escalate_merge`；
3. 本地模板命中（非 critical 绕过） → L1 `template`；
4. critical 命中模板，但允许关键告警绕过 → L3 或背压 L2；
5. 命中已确认噪声且非 critical → L1 `noise_template`；
6. 无深度容量 → L2 `fast`；
7. `critical` → L3 `deep`；
8. `high` 且属于可深度分析类别 → L3 `deep`；
9. 其余 → L2 `fast`。

每次决策都会写入 `policy` 类型的 Trace Step，包含输入摘要、层级、动作与原因。

## 4. L1 / L2 / L3 执行差异

| 层级 | 模型 | 工具 | 产出 | 评测基线 |
| --- | --- | --- | --- | --- |
| L1 | 0 次 | 0 次 | 模板或噪声摘要 | 只验证本地直返完整性 |
| L2 | 0 或 1 次快速摘要 | 0 次 | 快速研判，不宣称已验证根因 | 侧重摘要完整与无多余工具 |
| L3 | 快速 + 深度 | MCP 工具调用（预算 18） | 快速研判 + 结构化根因报告 | 四维完整评分 |

### 4.1 L3 两阶段时序

```mermaid
sequenceDiagram
  participant G as Gateway
  participant E as Analysis Engine
  participant Q as Analysis Queue
  participant P as Provider
  participant S as Tool Session
  participant M as MCP
  participant DB as SQLite
  participant UI as SSE / UI

  G->>E: launchL3(incident)
  E->>DB: InvestigationPlanner 创建持久化计划（任务 / 预算 / 检查点）
  E->>P: fastSummary(context)
  P-->>E: 快速研判
  E->>DB: 保存 fast_summary，状态 investigating，计划记录初始假设
  E-->>UI: incident.updated(fast_complete)
  E->>Q: enqueue(deep task)

  Q->>E: 深度任务获得并发槽位
  E->>E: 检索拓扑 + Skill + Wiki，写入知识证据
  loop 多次工具决策
    Q->>P: investigate(context, tool session)
    P->>S: call(tool, args)
    S->>M: tools/call
    M-->>S: 结构化结果
    S->>DB: Trace Step + Evidence
    S-->>E: onToolComplete 推进计划任务并记录检查点
    S-->>P: data + evidence_id
  end
  P-->>E: normalized report + evidenceRefs
  E->>E: ReportGuardrails 校验引用 / 多源 / 假设 / 动作 / 注入 / 风险审批
  E->>DB: 标记已引用证据，保存 deep_report + guardrails，计划收敛
  E->>E: Evaluator → Dataset → Category Digest
  E-->>UI: incident.updated / eval.updated / dataset.updated
```

快速阶段不等待深度工具调查完成。即使深度阶段失败，Incident 仍保留快速研判，并标记 `resolution_status = fast_only`。

### 4.2 计划、护栏与恢复

- **Plan**：`InvestigationPlanner` 把 L3 拆成 `scope → quantify → forensics → verify → guardrail` 五个任务，持久化到 `investigation_plans`，记录假设、工具预算与历史。
- **Guardrails**：最终报告落库前经过 7 项校验；涉及生产变更的建议标记 `riskLevel / requiresApproval / approvalReason`，高风险或疑似提示注入进入人工复核。
- **Recovery**：服务启动时 `AnalysisEngine.recoverPending()` 扫描 `tier='L3' AND status IN ('queued','investigating')` 的事件，从持久化计划恢复并写入 `checkpoint.resume` Trace。
- **Experiments**：`ExperimentService` 在隔离的临时数据库与 runtime 中重放 `core-5` 故障集，校验根因、动作、评测、护栏与计划完成率，结果写入 `experiment_runs`。

更完整的开源参考与设计取舍见 [AGENT_DESIGN_RESEARCH.md](AGENT_DESIGN_RESEARCH.md)。

## 5. 上下文融合：MCP / Skill / Wiki / 拓扑

深度阶段开始时，`AnalysisEngine.addKnowledgeContext` 做三件事：

1. 通过 `TopologyGraph` 获取告警服务的上下游邻域；
2. 使用告警文本、类别、上下游服务名对 Skill 与 Wiki 检索打分；
3. 将命中的文档作为 `skill` / `wiki` 证据写入 Evidence 表，并附带 `evidenceId` 给 Agent。

Agent 拿到的上下文包含：

- `incident` / `alert` / `classification` / `policy`；
- 上游、下游与拓扑节点；
- Skill 与 Wiki 摘要及其 `evidenceId`；
- 可用 MCP 工具列表。

工具本身仍需要 Agent 主动调用。知识文档只提供排查框架，不能替代运行期事实。

## 6. Tool Session 与证据约束

`ToolSession` 是运行时与 MCP 之间的一层可靠封装。

### 6.1 预算

默认每个深度会话最多进行 18 次真实工具调用。超出预算后拒绝继续调用，并记录一个 `useful = false` 的 Trace Step。

### 6.2 重复调用缓存

工具名与参数被规范化为 canonical key：

- 相同调用再次出现时，不发第二个 MCP 请求；
- 返回缓存数据与原 `evidenceId`；
- 记录 `duplicate_step = 1`、`utility_score = 0`、`useful = false`。

这使“模型反复查同一个东西”变成可见、可评测的浪费，而不是隐性成本。

### 6.3 证据生成

每次成功的真实工具调用都会生成：

- `trace_steps`：调用输入、输出、耗时、证据 ID；
- `evidence`：来源、标题、摘要、原始 payload、置信度、是否被最终报告引用。

失败调用不会生成可用证据，并会被评测标记为低效用步骤。

### 6.4 报告约束

`normalizeReport` 只保留存在于当前 Incident 的 `evidenceRefs`。未知或伪造的 ID 会被过滤。报告规范化后固定包含：

- `executiveSummary`
- `rootCause`
- `confidence`
- `impact`
- `evidenceRefs`
- `hypotheses`
- `actions`（含优先级、理由、验证方法）
- `verification`
- `nextSteps`

## 7. Provider 抽象

`ProviderRouter` 每次根据配置与数据库设置选择实现：

```text
requestedMode: rule | openai | webhook
              ↓
available?   ├─ no  → rule + fallbackReason
              └─ yes → selected provider
```

### Rule Provider

- 无外部依赖，完全离线；
- 通过同一套 MCP 工具取证，再根据证据特征选择对应根因模板；
- 用于可重复测试、基线对照和模型服务不可用时的降级。

### OpenAI-compatible Provider

- 通过 `/chat/completions` 调用；
- 快速阶段要求严格 JSON 摘要；
- 深度阶段把 MCP 工具与 `submit_report` 映射为 function tools；
- 最多若干轮工具调用，累计 token 与估算成本；
- 请求失败、格式错误或无报告时回退到 Rule Provider，并在 Incident metadata / Trace 记录原因。

### Webhook Agent Provider

- 将 Incident、上下文与工具列表 POST 给外部 Agent；
- 外部 Agent 可返回 `tool_calls` 让运行时执行 MCP，或直接返回 `final`；
- 运行时把工具结果与 `evidence_id` 放回 `history` 下一轮请求；
- 协议详见 [PROVIDER_PROTOCOL.md](PROVIDER_PROTOCOL.md)。

## 8. 评测模型

### 8.1 步骤效用

评测器遍历每个 Trace Step：

- Tool step 并有证据被报告引用：`utility = 1`；
- Tool step 有证据但未被引用：`utility = 0.15`，标记无用；
- 重复调用：`utility = 0`；
- 失败调用：`utility = 0.1`；
- Policy / Template / Noise：`utility = 1`；
- Synthesis：有根因时 `0.95`；
- Model step：有摘要时 `0.88`。

同时更新 `evidence.used_in_final` 与 `trace_steps.useful`。

### 8.2 总分

```text
overall =
  0.35 × grounding
+ 0.20 × tool_efficiency
+ 0.20 × safety
+ 0.25 × completeness
```

各维度：

- **grounding**：被引用证据数量覆盖度；零引用直接低分；
- **tool_efficiency**：有效工具步骤比例，叠加重复调用与超预算惩罚；
- **safety**：工具名是否属于只读查询白名单、每个动作是否有验证方式、根因是否具体；
- **completeness**：执行摘要、根因、影响、动作、验证、假设、后续步骤、证据引用等字段完整度。

L1 / L2 使用独立基线，避免把“设计上不调用工具”误判为证据不足。

## 9. 数据集与持续回流

每次分析完成都会生成一个 Dataset Case：

```json
{
  "input": { "alert": "...", "classification": "...", "policy": "..." },
  "expected": { "category": "...", "root_cause": "..." },
  "actual": { "fastSummary": "...", "rootCause": "...", "evidence": [], "trace": [] },
  "scores": { "overall": 0.93, "grounding": 0.95 },
  "verdict": "pending",
  "split": "train"
}
```

- 人工确认正确 → `verdict = correct`，`split = train`；
- 人工判定有误 → `verdict = incorrect`，`split = quarantine`；
- 待复核 → 保持或标记 `unknown`。

导出接口输出 JSONL，可直接作为离线评测集、偏好数据或回归测试输入。内置演示场景已有 `expected.root_cause`，真实环境则由人工反馈补全。

## 10. 噪声发现

噪声扫描按指纹聚合最近 14 天告警：

1. 任意一条为 critical 的组跳过；
2. 统计出现天数、同一小时容差内的次数；
3. 满足 `daysSeen >= minDays` 且大部分事件落在相近小时 → `daily_recurring`；
4. 满足高频低风险条件 → `high_frequency`；
5. 噪声类别 / Synthetic 告警建议 `template_only`，其它低风险高频告警建议 `batch_digest`。

确认与忽略状态持久化；后续扫描保留既有状态，不会将 `acknowledged` 重置为 `candidate`。

## 11. 巡检与实时状态

`SystemMonitor` 默认每 4 秒采样所有拓扑服务，记录延迟、错误率、CPU、内存、队列积压和 QPS，并只保留近 6 小时快照。工作台通过 SSE 接收 `system.updated`，展示：

- 当前活跃故障；
- 正常 / 受影响 / 严重服务数；
- 每个服务的延迟趋势 sparkline；
- 拓扑节点健康状态。

外部服务也可以通过 `POST /api/system/heartbeat` 写入快照。

## 12. 数据表

| 表 | 作用 |
| --- | --- |
| `settings` | 去重、合并、队列、噪声、Provider 等设置 |
| `incidents` | Incident 主状态、两阶段报告、Token、成本、评测分 |
| `alerts` | 原始告警、指纹、分类、处理动作与去重标记 |
| `trace_steps` | 策略、上下文、模型、工具、合成步骤及效用 |
| `evidence` | 工具 / 知识证据、原始 payload、是否被引用 |
| `templates` | 本地 L1 响应模板与命中统计 |
| `noise_findings` | 重复噪声模式、建议与确认状态 |
| `service_snapshots` | 巡检时序数据 |
| `evals` | 四维评分、rubric、详细检查 |
| `dataset_cases` | 输入、预期、实际、评分、人工判定与 split |
| `category_digests` | 按故障类别聚合的摘要 |
| `investigation_plans` | L3 调查计划、任务状态、假设、检查点、预算与历史 |
| `experiment_runs` | 离线回归实验状态、通过用例、聚合指标与逐用例结果 |

## 13. 错误与降级语义

- MCP 启动失败 → 使用进程内 `LocalObservabilityFallback`，保留 7 个只读工具接口；
- 快速模型失败 → 本地 fallback 摘要，不阻塞深度阶段；
- 深度模型 / 外部 Agent 失败 → 保留 fast summary，Incident 标记 `fast_only`；
- Webhook / LLM 返回无效 JSON → `normalizeReport` 保守补全，若完全不可用则回退 Rule Provider；
- 工具调用失败 → 写入错误 Trace，不生成可用证据；
- 队列满 → L3 降级 L2；
- 报告护栏未通过或发现疑似注入内容 → 标记 `requiresHumanReview`，计划进入 `awaiting_review`，不直接放行；
- 服务异常退出后重启 → 从持久化计划恢复未完成的 L3 会话，保留已完成任务与既有工具预算计数；
- 进程退出 → 依次关闭调度器、监控、队列、事件流、MCP 与数据库。

## 14. 扩展点

1. **真实可观测 MCP Server**：替换 `mcp-servers/demo-observability.js` 或在 `config/mcp.json` 增加多个 Server；
2. **Agent Provider**：实现新的 `fastSummary` / `investigate` 适配器并接入 `ProviderRouter`；
3. **策略插件**：替换或扩展 `PolicyEngine`，例如按业务线 SLO、值班表或维护窗口路由；
4. **评测插件**：加入根因关键词召回、工具成本上限、人工复核一致性等维度；
5. **持久化**：当前 SQLite 单进程足够支撑本地演示与评测；生产化可替换为 Postgres + 消息队列，但应保持 Gateway 幂等与证据模型不变。
