# Agent 设计参考与落地映射

这份文档记录 OncallArena 参考了哪些成熟开源 Agent 工程，以及哪些原则被真正落进了代码，而不是停留在 README 里。

## 为什么这样选型

On-call 是一个典型的**长链路、工具密集、错误成本高**的 Agent 场景：它需要能排障，更需要能证明结论、控制预算、失败可恢复、变更有边界。因此我们没有堆叠多 Agent 角色，而是把工程重点放在四件事上：

1. **有计划的工具调查**，而不是让模型自由漫游；
2. **可校验、可审批的结论**，而不是无条件相信模型输出；
3. **可回放、可评测、可恢复的运行轨迹**；
4. **固定故障集上的回归实验**，而不是只看一次演示效果。

## 开源项目参考

| 项目 | 值得借鉴的设计 | OncallArena 的落地 |
| --- | --- | --- |
| [robusta-dev/holmesgpt](https://github.com/robusta-dev/holmesgpt) | Agentic investigation loop；按数据源组织 toolsets；工具输出裁剪与上下文预算；定时健康巡检 | 7 个只读 MCP 工具按拓扑、指标、日志、发布、配置分组；`ToolSession` 控制调用预算、重复调用缓存与证据落库；`SystemMonitor` 持续记录服务状态 |
| [langchain-ai/langgraph](https://github.com/langchain-ai/langgraph) | Durable execution；checkpoint；human-in-the-loop；显式状态机 | `InvestigationPlanner` 将 L3 调查拆成 `scope → quantify → forensics → verify → guardrail` 五个任务，持久化到 `investigation_plans`；`AnalysisEngine.recoverPending()` 在服务重启后恢复 `queued / investigating` 会话并记录 `checkpoint.resume` |
| [openai/openai-agents-python](https://github.com/openai/openai-agents-python) | Agents / handoffs / agents-as-tools；input & output guardrails；human approval；sessions；tracing | `ReportGuardrails` 在报告落库前做引用完整性、多源交叉、假设纪律、动作可验证性、变更审批与提示注入检查；处置建议附带 `riskLevel / requiresApproval / approvalReason`，变更类动作进入人工审批门禁；全链路写入 `trace_steps` |
| [pydantic/pydantic-ai](https://github.com/pydantic/pydantic-ai) | 类型化端到端；结构化输出；持久化运行；Pydantic Evals 式评测 | 报告、计划、证据、评测均以显式结构持久化和校验；Provider 输出统一归一化为 `report + actions + evidenceRefs`；确定性 Rule Agent 与模型 / Webhook Provider 共用同一套约束与评分 |
| [langfuse/langfuse](https://github.com/langfuse/langfuse) | tracing；datasets；experiments；prompt / skill 版本管理 | `Evaluator` 标注每个 trace 步骤是否真正被最终报告引用；人工反馈样本进入训练 / 隔离集并可导出 JSONL；`ExperimentService` + `benchmark-suite.js` 在隔离数据库中重放 5 类故障并保存历史实验与指标基线 |
| [All-Hands-AI/OpenHands](https://github.com/All-Hands-AI/OpenHands) | Agent Server 与事件流；多后端执行；自托管与沙箱边界 | Fastify 风格的原生 HTTP + SSE 工作台；Rule / OpenAI-compatible / Webhook 三类推理后端；只读工具白名单，Agent 只提建议、不直接执行生产变更 |
| [letta-ai/letta](https://github.com/letta-ai/letta) | Stateful agent 与记忆分层 | 当前聚焦事件级状态（计划、证据、Trace、评测）而非引入向量数据库；Skill / Wiki 通过可热重载的本地知识库注入，保持可解释与零外部依赖 |

## 三项核心升级

### 1. Planner → Executor → Verifier：可恢复的调查计划

代码入口：

- `src/services/investigation-planner.js`
- `src/services/analysis-engine.js`（`launchL3` / `runDeepStage` / `recoverPending`）
- `src/agents/tool-session.js`（`onToolComplete` 回调）

设计要点：

- 每个 L3 事件对应一份持久化计划：任务、假设、检查点、工具预算、历史记录。
- 工具调用完成后推进对应任务，缓存命中不消耗工具预算。
- 计划状态与任务证据数直接暴露在工作台事件详情页。
- 进程异常退出后，启动阶段自动扫描未完成 L3 会话，从检查点恢复而不是丢掉现场。
- 规划与恢复本身也是 Trace 步骤，可被评测与审计。

设计取舍：Oncall 的排障路径相对确定，因此采用**单编排器 + 显式计划**，而不是多 Agent 角色互聊。相比多 Agent 戏剧性，确定性计划更省 token、更可测、也更容易在面试中讲清楚失败边界。

### 2. 报告护栏与人工审批门禁

代码入口：

- `src/agents/report-guardrails.js`
- `src/services/analysis-engine.js`（落库前调用 `ReportGuardrails.verify`）
- `src/services/evaluator.js`（护栏未通过会扣减安全分并写入评测明细）

检查项：

| 检查 | 作用 |
| --- | --- |
| `citation_integrity` | 报告引用的 `evidence_id` 必须真实存在且非空；悬空引用直接不通过并显著下调置信度 |
| `source_triangulation` | 至少 3 条有效引用、其中 2 条来自 MCP 工具，形成多源交叉验证 |
| `hypothesis_discipline` | 至少保留 2 个竞争假设，并给出支持或排除理由 |
| `action_verification` | 每条处置建议必须包含恢复验证方式 |
| `change_risk_gate` | 生产配置、流量、代码变更标记为需人工审批；删除、清空、强制下线等不可逆动作升级为高风险 |
| `untrusted_content` | 扫描工具输出中的提示注入模式，命中时标记可疑证据并转人工复核 |
| `confidence_calibration` | 根据证据覆盖与引用完整性校准置信度，避免“证据少但口气大” |

边界：护栏不会直接执行任何变更动作；高风险建议只输出审批标记与原因，真正的执行器可以在后续接入时消费 `requiresApproval` 与 `riskLevel` 字段。

### 3. 隔离回归实验与指标基线

代码入口：

- `src/services/benchmark-suite.js`（`slow-query` / `bad-canary` / `retry-storm` / `kafka-poison` / `cache-stampede`）
- `src/services/experiment-runner.js`
- `scripts/benchmark.js`
- `GET /api/experiments`、`POST /api/experiments/run`、`GET /api/experiments/:id`
- 工作台“评测与数据”页

运行方式：

```bash
npm run benchmark
```

每次实验都会在 `os.tmpdir()` 下创建隔离数据库与 runtime，不影响工作台当前数据。套件逐条注入故障并校验：

- 根因关键词与处置动作是否符合场景预期；
- 四维评测综合分是否达到阈值；
- 报告护栏是否通过；
- 调查计划是否全部收敛；
- 汇总通过率、平均评测、证据落地、护栏通过率、计划完成率、平均工具调用与平均耗时。

实验结果保存在 `experiment_runs`，可在工作台点击“运行基准”触发并查看历史对比，形成“改动 → 回归 → 指标对比”的工程闭环。

## 当前明确不做的事

- **不做多 Agent 对话编排**：Oncall 核心矛盾是证据与可靠性，不是角色数量。
- **不让 Agent 自动执行生产变更**：只读工具 + 建议 + 审批标记是刻意保留的安全边界。
- **不引入外部服务依赖**：SQLite + 原生 HTTP + stdio MCP 即可本地复现，降低演示与评审门槛。
- **不把实验跑在真实 Provider 上**：当前回归实验仅支持 `providerMode=rule`，保证基线确定性与零成本；真实模型对比可作为后续扩展。

## 进一步演进路线

1. **模型对比实验**：允许 `providerMode=openai/webhook` 进入同一回归套件，比较不同模型在相同故障集上的得分、工具步数与耗时。
2. **对抗数据集**：把悬空引用、提示注入、工具失败、超预算等样本固化为隔离回归用例。
3. **审批工作流持久化**：将 `requiresApproval` 动作落成待审批队列，记录审批人、拒绝原因与执行结果。
4. **真实可观测接入**：用真实 Prometheus / Loki / Jaeger / 部署系统的 MCP Server 替换演示数据源，其余编排、护栏与评测逻辑保持不变。
5. **OpenTelemetry 导出**：把 `trace_steps` 映射为标准 span，接入现有企业观测体系。
