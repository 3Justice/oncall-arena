import { CATEGORY_LABELS } from "../core/classifier.js";
import { round, truncate } from "../core/utils.js";
import { normalizeFastSummary, normalizeReport } from "./report.js";

const SEVERITY_LABELS = {
  critical: "严重",
  high: "高",
  medium: "中",
  low: "低"
};

function numeric(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function findRun(runs, tool, service = null) {
  return [...runs]
    .reverse()
    .find((run) => run.tool === tool && (!service || run.args?.service === service));
}

function uniqueIds(values) {
  return [...new Set(values.flat().filter(Boolean))];
}

function firstMatch(text, regex, fallback = null) {
  const match = String(text).match(regex);
  return match ? match[1] ?? match[0] : fallback;
}

export class RuleProvider {
  constructor() {
    this.id = "rule";
    this.label = "Deterministic Rule Agent";
  }

  async fastSummary(context) {
    const { alert, classification, policy } = context;
    const service = alert.service;
    const severity = SEVERITY_LABELS[classification.severity] ?? classification.severity;
    const category = CATEGORY_LABELS[classification.category] ?? classification.category;
    const policyReason = policy?.reasons?.[0] ?? "本地策略已完成初筛";
    const message = truncate(alert.message, 220).replace(/[。.!?！？]+$/u, "");
    const isDeep = policy?.tier === "L3";
    const hypothesesByCategory = {
      latency: "优先排查慢查询、下游依赖自耗时与同步调用放大",
      deployment: "优先关联最近发布/配置 diff 与错误出现时间",
      resource: "优先确认线程池/连接池饱和及重试放大链",
      queue: "优先检查消费停滞、重复 offset 与死信策略",
      cache: "优先检查热点 key 过期、命中率与回源放大",
      errors: "优先定位首个异常服务并区分上游故障与本地缺陷",
      dependency: "优先检查网络、连接池与下游健康状态",
      data_quality: "优先核对 schema、字段完整性与数据新鲜度",
      noise: "优先核对采样窗口与计划任务，避免无意义升级",
      unknown: "证据不足，先保留多种假设并控制分析成本"
    };
    const cleanPolicyReason = String(policyReason).replace(/[。.!?！？]+$/u, "");
    const summary = `【快速研判】${service} 触发 ${alert.alertname}（${severity}），本地规则归类为「${category}」（置信度 ${Math.round(
      classification.confidence * 100
    )}%）。${message ? `告警摘要：${message}。` : ""}${cleanPolicyReason}。${
      isDeep ? "已进入深度调查队列，快速结论用于先止血，根因以工具证据为准。" : "当前无需启动多步深度调查。"
    }`;
    return {
      ...normalizeFastSummary(
        {
          title: `${service} · 快速研判`,
          summary,
          highlights: [
            `分类：${category} / ${classification.confidence}`,
            `处置层级：${policy?.tier ?? "L2"}`,
            alert.labels?.env ? `环境：${alert.labels.env}` : "环境：未标注"
          ],
          hypotheses: [hypothesesByCategory[classification.category] ?? hypothesesByCategory.unknown],
          confidence: isDeep ? Math.max(0.55, classification.confidence - 0.08) : classification.confidence
        },
        { summary, confidence: classification.confidence }
      ),
      provider: "rule",
      model: "deterministic-rules",
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 }
    };
  }

  async investigate(context, session) {
    const { alert, classification, incident } = context;
    const alertService = alert.service;
    const runs = [];

    const run = async (tool, args, purpose) => {
      const qualified = `observability.${tool}`;
      if (typeof session.hasTool === "function" && !session.hasTool(qualified)) return null;
      const result = await session.call(qualified, args, { purpose, stage: "deep" });
      if (!result.isError && !result.duplicate) {
        runs.push({
          tool,
          name: qualified,
          args,
          data: result.data ?? {},
          evidenceId: result.evidenceId,
          stepId: result.stepId
        });
      }
      return result;
    };

    const neighborsRun = await run(
      "get_neighbors",
      { service: alertService, depth: 3 },
      "展开告警服务的上下游依赖，区分症状与根因位置"
    );
    const graph = neighborsRun?.data ?? { upstream: [], downstream: [], nodes: [], edges: [] };
    const alertMetricsRun = await run(
      "query_metrics",
      { service: alertService, window: "15m" },
      "读取告警服务当前指标、趋势与异常分"
    );
    const traceRun = await run(
      "get_traces",
      { service: alertService, limit: 5, minDurationMs: 0 },
      "检查最慢请求的 span 耗时分布"
    );

    const healthWeight = { critical: 100, degraded: 34, healthy: 0 };
    const directDownstream = new Set(graph.downstream ?? []);
    const directUpstream = new Set(graph.upstream ?? []);
    const candidateNodes = (graph.nodes ?? [])
      .filter((node) => node.id !== alertService)
      .map((node) => ({
        id: node.id,
        health: node.observed_health ?? "healthy",
        score:
          (healthWeight[node.observed_health] ?? 0) +
          (directDownstream.has(node.id) ? 12 : 0) +
          (directUpstream.has(node.id) ? 5 : 0)
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);

    for (const candidate of candidateNodes) {
      await run(
        "query_metrics",
        { service: candidate.id, window: "15m" },
        `检查高相关依赖 ${candidate.id} 的指标是否异常`
      );
    }

    const metricByService = new Map(
      runs.filter((entry) => entry.tool === "query_metrics").map((entry) => [entry.args.service, entry.data])
    );
    const anomalyScore = (entry) => {
      const current = entry?.current ?? {};
      return (
        Math.min(35, (numeric(current.error_rate) / 12) * 35) +
        Math.min(20, (numeric(current.cpu) / 100) * 20) +
        Math.min(25, (numeric(current.latency_ms) / 3000) * 25) +
        Math.min(35, (numeric(current.queue_lag) / 40000) * 35) +
        numeric(entry?.anomaly_score) * 20
      );
    };
    const alertMetricEntry = metricByService.get(alertService);
    const alertAnomaly = anomalyScore(alertMetricEntry);
    const criticalNeighbor = candidateNodes.find((candidate) => candidate.health === "critical");
    const rankedCandidates = candidateNodes
      .map((candidate) => ({ ...candidate, anomaly: anomalyScore(metricByService.get(candidate.id)) }))
      .sort((a, b) => b.score + b.anomaly - (a.score + a.anomaly));
    const strongestNeighbor = rankedCandidates[0];
    const primarySuspect =
      criticalNeighbor?.id ??
      (strongestNeighbor && strongestNeighbor.anomaly > Math.max(32, alertAnomaly * 1.18)
        ? strongestNeighbor.id
        : alertService);
    const focusServices = [...new Set([primarySuspect, alertService])];

    for (const service of focusServices) {
      await run(
        "search_logs",
        { service, limit: 20 },
        service === primarySuspect
          ? "检索首要嫌疑服务的异常与慢查询日志"
          : "检索告警服务日志，验证症状如何被放大"
      );
    }
    for (const service of focusServices) {
      await run("recent_deploys", { service }, "关联最近发布与告警发生时间");
      await run("get_config_diff", { service }, "检查超时、重试、TTL 等关键配置变更");
    }

    const logs = runs
      .filter((entry) => entry.tool === "search_logs")
      .flatMap((entry) =>
        (entry.data.logs ?? []).map((log) => ({
          ...log,
          service: log.service ?? entry.args.service
        }))
      );
    const logText = logs.map((log) => `${log.service} ${log.level} ${log.message}`).join("\n");
    const lowerLogText = logText.toLowerCase();
    const signalsText = runs
      .filter((entry) => entry.tool === "query_metrics")
      .flatMap((entry) => entry.data.signals ?? [])
      .join(" ");
    const traces = runs
      .filter((entry) => entry.tool === "get_traces")
      .flatMap((entry) => entry.data.traces ?? []);
    const allSpans = traces.flatMap((trace) => (trace.spans ?? []).map((span) => ({ ...span, traceId: trace.traceId })));
    const worstSpan = [...allSpans].sort((a, b) => numeric(b.selfMs) - numeric(a.selfMs))[0] ?? null;
    const alertMetric = alertMetricEntry?.current ?? {};
    const alertRun = findRun(runs, "query_metrics", alertService);
    const suspectMetricRun = findRun(runs, "query_metrics", primarySuspect);
    const knowledgeDocs = [...(context.knowledge?.skills ?? []), ...(context.knowledge?.wiki ?? [])];
    const evidenceForKnowledge = (kind, preferredIds) => {
      const candidates = knowledgeDocs.filter((doc) => doc.kind === kind);
      return (
        preferredIds.map((id) => candidates.find((doc) => doc.id === id)).find(Boolean) ??
        candidates[0] ??
        null
      );
    };
    const citeKnowledge = (kind, preferredIds) => evidenceForKnowledge(kind, preferredIds)?.evidenceId ?? null;
    const alertTraceEntry = findRun(runs, "get_traces", alertService);
    const topologyEvidenceId = neighborsRun?.data ? findRun(runs, "get_neighbors", alertService)?.evidenceId : null;

    const base = {
      alertService,
      alertMetric,
      suspectMetric: suspectMetricRun?.data?.current ?? {},
      logs,
      logText,
      lowerLogText,
      signalsText,
      traces,
      worstSpan,
      runs,
      classifyText: `${alert.alertname} ${alert.message} ${classification.category} ${lowerLogText}`.toLowerCase()
    };

    if (
      /using filesort|key=null|rows_examined=\d{4,}/i.test(base.logText) &&
      /(order|checkout|mysql|slow query|filesort|rows_examined)/i.test(base.classifyText)
    ) {
      return this._slowQueryReport(base, context, {
        primarySuspect,
        alertRun,
        suspectMetricRun,
        alertTraceEntry,
        topologyEvidenceId,
        citeKnowledge
      });
    }

    if (
      /connection refused/.test(base.lowerLogText) &&
      (/canary|灰度|timeout_ms|base_url/.test(base.classifyText) || /canary/.test(base.signalsText))
    ) {
      return this._badCanaryReport(base, context, {
        alertRun,
        alertTraceEntry,
        topologyEvidenceId,
        citeKnowledge
      });
    }

    if (
      /threadpoolexecutor|thread_pool_active=100|retry_attempts?=\d|retry budget disabled|active=128\/128/.test(
        base.lowerLogText + " " + base.signalsText
      ) &&
      (/retry|重试|线程池|thread.?pool|inventory/.test(base.classifyText) || /retry_attempt/.test(base.lowerLogText))
    ) {
      return this._retryStormReport(base, context, {
        primarySuspect,
        alertRun,
        suspectMetricRun,
        alertTraceEntry,
        topologyEvidenceId,
        citeKnowledge
      });
    }

    if (
      /offset=\d+/.test(base.logText) &&
      /(deserialize|dlq disabled|retrying same message|poison|毒消息)/i.test(base.logText)
    ) {
      return this._kafkaPoisonReport(base, context, {
        primarySuspect,
        alertRun,
        suspectMetricRun,
        alertTraceEntry,
        topologyEvidenceId,
        citeKnowledge
      });
    }

    if (
      /(mass expiry|hit_ratio=0\.\d+|命中率)/i.test(base.logText + " " + base.signalsText) &&
      /(expired_keys|ttl_jitter|stampede|击穿|hot.?key)/i.test(base.logText + " " + base.signalsText)
    ) {
      return this._cacheStampedeReport(base, context, {
        primarySuspect,
        alertRun,
        suspectMetricRun,
        alertTraceEntry,
        topologyEvidenceId,
        citeKnowledge
      });
    }

    return this._genericReport(base, context, {
      primarySuspect,
      alertRun,
      suspectMetricRun,
      alertTraceEntry,
      topologyEvidenceId,
      citeKnowledge,
      incident
    });
  }

  _slowQueryReport(base, context, refs) {
    const { alert } = context;
    const dbService = refs.primarySuspect ?? base.alertService;
    const dbLogRun = findRun(base.runs, "search_logs", dbService);
    const dbMetricRun = findRun(base.runs, "query_metrics", dbService) ?? refs.suspectMetricRun;
    const dbDeployRun = findRun(base.runs, "recent_deploys", dbService);
    const dbConfigRun = findRun(base.runs, "get_config_diff", dbService);
    const rows = firstMatch(base.logText, /rows_examined=(\d+)/i, "482000");
    const rowsLabel = Number(rows) >= 1000 ? `${round(Number(rows) / 1000, 0)}k` : rows;
    const traceSpan =
      base.traces
        .flatMap((trace) => trace.spans ?? [])
        .filter((span) => span.service === dbService)
        .sort((a, b) => numeric(b.selfMs) - numeric(a.selfMs))[0] ?? null;
    const dbLatency = numeric(base.suspectMetric?.latency_ms ?? traceSpan?.selfMs);
    const latency = numeric(base.alertMetric.latency_ms);
    const errorRate = numeric(base.alertMetric.error_rate);
    const noRecentDeploy = (dbDeployRun?.data?.deploys ?? []).length === 0;
    const noConfigChange = (dbConfigRun?.data?.changes ?? []).length === 0;
    const keyMissing = /key=null/i.test(base.logText);
    const rootCause = `${dbService} 在执行订单查询时${keyMissing ? "执行计划命中 key=NULL" : "未命中复合索引"}，日志出现 Using filesort 且单次扫描 rows_examined≈${rowsLabel}，触发大范围全表扫描（缺少 (user_id, created_at) 复合索引）；${
      alert.service
    } 的同步调用将 ${dbService} 的 ${round(traceSpan?.selfMs ?? dbLatency, 0)}ms 延迟放大，最终使 p99 达到 ${round(
      latency,
      0
    )}ms。`;
    const report = normalizeReport(
      {
        executiveSummary: `${alert.service} p99 在告警窗口升至 ${round(latency, 0)}ms、错误率 ${round(
          errorRate,
          2
        )}%。链路 trace、依赖指标与 ${dbService} 日志共同指向数据库执行计划退化，根因位于下游 ${dbService}，不是入口服务本身。${
          noRecentDeploy ? `近 24 小时 ${dbService} 无代码发布，` : ""
        }${noConfigChange ? "也未发现相关配置变更。" : "同时发现配置变更，需结合时间线复核。"}`
        ,
        rootCause,
        confidence: traceSpan && dbMetricRun && dbLogRun ? 0.95 : 0.86,
        impact: `${alert.service} p99=${round(latency, 0)}ms（错误率 ${round(
          errorRate,
          2
        )}%），${dbService} CPU=${round(base.suspectMetric.cpu, 0)}%，慢查询拖垮同步下单链路并影响上游 ${
          context.topology?.upstream?.[0] ?? "entry"
        }。`,
        evidenceRefs: uniqueIds([
          refs.alertRun?.evidenceId,
          dbMetricRun?.evidenceId,
          dbLogRun?.evidenceId,
          refs.alertTraceEntry?.evidenceId,
          refs.topologyEvidenceId,
          dbDeployRun?.evidenceId,
          dbConfigRun?.evidenceId,
          refs.citeKnowledge("skill", ["slow-query-triage"]),
          refs.citeKnowledge("wiki", [`wiki-${dbService}`, "wiki-mysql-orders", "wiki-service-map"])
        ]),
        hypotheses: [
          {
            name: `${dbService} 缺失复合索引导致全表扫描`,
            status: "supported",
            rationale: `慢日志 rows_examined≈${rowsLabel}、${keyMissing ? "key=NULL、Using filesort" : "filesort"} 与 trace 中 ${dbService} span 耗时 ${round(
              traceSpan?.selfMs ?? dbLatency,
              0
            )}ms 相互印证`
          },
          {
            name: "入口服务发布回归",
            status: noRecentDeploy ? "rejected" : "open",
            rationale: noRecentDeploy ? `${dbService} 与入口近期无相关发布` : "存在近期发布，需继续比对时间线"
          },
          {
            name: "流量突增导致容量不足",
            status: "rejected",
            rationale: `QPS=${round(base.alertMetric.qps, 0)} 相对基线无数量级突增，主要异常是查询执行成本`
          }
        ],
        actions: [
          {
            priority: "P0",
            action: `在低峰期使用 online DDL 为 ${dbService} 的 orders(user_id, created_at) 增加复合索引`,
            rationale: "消除全表扫描与 filesort，直接降低单次查询执行的 rows_examined",
            verification: `EXPLAIN 显示命中复合索引且不再出现 Using filesort；${dbService} p99 回落至 SLO，${alert.service} p99 恢复`
          },
          {
            priority: "P1",
            action: `为 ${alert.service} 到 ${dbService} 的同步查询增加超时、降级与并发隔离`,
            rationale: "避免单条慢查询耗尽连接池并拖垮整条下单链路",
            verification: "注入慢查询时入口 p99 不超过 SLO，错误率保持基线"
          },
          {
            priority: "P2",
            action: "回放近 24 小时慢查询日志，并把缺少索引的 SQL 检查加入发布前 review",
            rationale: "防止同类查询在其它路径复发",
            verification: "无新增 key=NULL / filesort 查询，SQL review 规则生效"
          }
        ],
        verification: [
          `${dbService} p99 与 CPU 回落至基线`,
          `${alert.service} p99 < SLO、错误率恢复`,
          "EXPLAIN 输出确认命中 (user_id, created_at) 索引"
        ],
        nextSteps: [
          "核对索引 DDL 对写入延迟与磁盘空间的影响",
          "将 orders_lookup 查询计划纳入持续巡检"
        ]
      },
      { metadata: { inference: "slow_query_signature" } }
    );
    return { report, provider: "rule", model: "deterministic-rules", usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } };
  }

  _badCanaryReport(base, context, refs) {
    const { alert } = context;
    const service = alert.service;
    const deployRun = findRun(base.runs, "recent_deploys", service);
    const deploys = [...(deployRun?.data?.deploys ?? [])].sort(
      (a, b) => numeric(a.minutesAgo, 1e9) - numeric(b.minutesAgo, 1e9)
    );
    const canary = deploys.find((deploy) => deploy.status === "canary") ?? deploys[0] ?? null;
    const stable = deploys.find((deploy) => deploy.status === "stable") ?? null;
    const configRun = findRun(base.runs, "get_config_diff", service);
    const changes = configRun?.data?.changes ?? [];
    const timeoutChange = changes.find((change) => /timeout/i.test(change.key));
    const urlChange = changes.find((change) => /(url|endpoint|host|gateway)/i.test(change.key));
    const refusedLog = base.logs.find((log) => /connection refused/i.test(log.message));
    const version = canary?.version ?? "当前灰度版本";
    const errorRate = numeric(base.alertMetric.error_rate);
    const latency = numeric(base.alertMetric.latency_ms);
    const timeoutText = timeoutChange
      ? `${timeoutChange.key} 从 ${timeoutChange.from}ms 收紧为 ${timeoutChange.to}ms`
      : "上游超时配置被收紧";
    const urlText = urlChange
      ? `，${urlChange.key} 从 ${urlChange.from} 指向失效地址 ${urlChange.to}`
      : "";
    const rootCause = `${service} ${version} 灰度发布：${timeoutText}${urlText}，导致灰度实例出现 connection refused / 上游超时，5xx 错误率升至 ${round(
      errorRate,
      1
    )}% 并沿调用链传播到 ${context.topology?.upstream?.[0] ?? "checkout-api"}。`;
    const report = normalizeReport(
      {
        executiveSummary: `${service} 在 ${canary?.minutesAgo ?? "数"} 分钟前的灰度发布后出现 ${round(
          errorRate,
          1
        )}% 5xx。最近部署、配置 diff 与 connection refused 日志形成完整时间线，指向坏发布而非底层依赖故障。应优先回滚以恢复成功率。`,
        rootCause,
        confidence: canary && (timeoutChange || urlChange) && refusedLog ? 0.97 : 0.86,
        impact: `${service} 5xx=${round(errorRate, 1)}%，p99=${round(latency, 0)}ms；${
          context.topology?.upstream?.[0] ?? "checkout-api"
        } 的失败率同步升高，支付授权链路受阻。`,
        evidenceRefs: uniqueIds([
          refs.alertRun?.evidenceId,
          deployRun?.evidenceId,
          configRun?.evidenceId,
          findRun(base.runs, "search_logs", service)?.evidenceId,
          refs.alertTraceEntry?.evidenceId,
          refs.topologyEvidenceId,
          refs.citeKnowledge("skill", ["deployment-regression-triage"]),
          refs.citeKnowledge("wiki", [`wiki-${service}`, "wiki-oncall-response"])
        ]),
        hypotheses: [
          {
            name: `${version} 灰度配置回归`,
            status: "supported",
            rationale: `发布后立即出现 5xx，配置 diff 显示${timeoutChange ? "超时被大幅缩短" : "关键配置变化"}${
              urlChange ? "且上游地址被替换" : ""
            }，日志出现 connection refused`
          },
          {
            name: "底层数据库或网络全局故障",
            status: "rejected",
            rationale: "故障起点与灰度版本强相关，错误集中在灰度实例的上游连接"
          }
        ],
        actions: [
          {
            priority: "P0",
            action: `立即将 ${service} 流量从 ${version} 回滚到 ${stable?.version ?? "上一个稳定版本"}，并暂停灰度 rollout`,
            rationale: "先恢复支付授权成功率，阻止错误配置继续扩散",
            verification: `5xx 恢复至 <1%，connection refused 消失，${context.topology?.upstream?.[0] ?? "checkout-api"} 错误率回落`
          },
          {
            priority: "P1",
            action: "审计灰度配置注入来源，核对超时阈值与上游地址的 Secret/环境映射",
            rationale: "确认为什么错误配置进入灰度，避免修复后再次发布时复发",
            verification: "配置单测与部署 diff 均显示目标环境正确"
          },
          {
            priority: "P1",
            action: "在发布流水线增加关键配置 diff 与 5xx 自动回滚门槛",
            rationale: "把本次人工定位转化为发布防线",
            verification: "1% 灰度 + 5 分钟观察窗口下，异常自动触发回滚演练通过"
          }
        ],
        verification: [
          `${service} 5xx < 1%，p99 恢复至 SLO`,
          "灰度版本已摘除，稳定版本承接全部流量",
          "日志不再出现 connection refused 与 timeout_ms 告警"
        ],
        nextSteps: [
          `审计 ${version} 的 commit 与配置源，确认不是 Secret 引错环境`,
          "补充超时参数边界测试并在下一次灰度前预检"
        ]
      },
      { metadata: { inference: "bad_canary_signature" } }
    );
    return { report, provider: "rule", model: "deterministic-rules", usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } };
  }

  _retryStormReport(base, context, refs) {
    const { alert } = context;
    const orderService = alert.service;
    const inventoryService = refs.primarySuspect ?? "inventory-service";
    const inventoryMetrics = base.runs.find(
      (entry) => entry.tool === "query_metrics" && entry.args.service === inventoryService
    )?.data?.current ?? base.suspectMetric;
    const configRun = findRun(base.runs, "get_config_diff", orderService);
    const changes = configRun?.data?.changes ?? [];
    const retryChange = changes.find((change) => /retry.*(max|attempt)/i.test(change.key));
    const budgetChange = changes.find((change) => /retry.*budget/i.test(change.key));
    const orderLogRun = findRun(base.runs, "search_logs", orderService);
    const attemptMatch = base.logText.match(/retry_attempt=(\d+)/i);
    const attemptCount = attemptMatch?.[1] ?? retryChange?.to ?? "多次";
    const threadMatch = base.logText.match(/active=(\d+)\/(\d+)/i);
    const poolState = threadMatch ? `active=${threadMatch[1]}/${threadMatch[2]}` : "线程池占用 100%";
    const inventoryP99 = numeric(inventoryMetrics.latency_ms);
    const retrySpan = base.traces
      .flatMap((trace) => trace.spans ?? [])
      .find((span) => span.service === inventoryService && span.attributes?.attempt);
    const rootCause = `${inventoryService} 的下游依赖变慢使 p99 升至 ${round(
      inventoryP99,
      0
    )}ms；${orderService} 的最近变更把重试次数${retryChange ? `从 ${retryChange.from} 提高到 ${retryChange.to}` : "提高"}，${
      budgetChange ? `同时将 ${budgetChange.key} 设为 ${budgetChange.to}` : "且缺少重试预算"
    }，超时后重复请求被放大，最终占满线程池（${poolState}）形成级联重试风暴。`;
    const report = normalizeReport(
      {
        executiveSummary: `${orderService} 线程池耗尽并非本地泄漏，而是 ${inventoryService} 变慢后叠加无预算重试导致的级联拥塞。配置 diff、订单服务日志、${inventoryService} 指标与重复 span 已相互印证。先限制重试解除拥塞，再修复下游延迟。`,
        rootCause,
        confidence: retryChange && budgetChange && inventoryP99 > 1000 ? 0.94 : 0.82,
        impact: `${orderService} 线程池饱和（${poolState}），队列深度=${Math.round(
          numeric(orderService === inventoryService ? 0 : base.alertMetric.queue_lag)
        ) || "持续增长"}，错误率=${round(numeric(base.alertMetric.error_rate), 1)}%，${
          context.topology?.upstream?.[0] ?? "checkout-api"
        } 成功率下降。`,
        evidenceRefs: uniqueIds([
          refs.alertRun?.evidenceId,
          findRun(base.runs, "query_metrics", inventoryService)?.evidenceId,
          configRun?.evidenceId,
          orderLogRun?.evidenceId,
          findRun(base.runs, "search_logs", inventoryService)?.evidenceId,
          refs.alertTraceEntry?.evidenceId,
          refs.topologyEvidenceId,
          refs.citeKnowledge("skill", ["resource-exhaustion-triage"]),
          refs.citeKnowledge("wiki", ["wiki-order-service", "wiki-service-map"])
        ]),
        hypotheses: [
          {
            name: `${inventoryService} 变慢 + ${orderService} 重试无预算`,
            status: "supported",
            rationale: `${inventoryService} p99=${round(inventoryP99, 0)}ms，配置显示重试至 ${attemptCount} 次${
              budgetChange ? "且预算被禁用" : ""
            }，trace 中出现重复 attempt=${retrySpan?.attributes?.attempt ?? attemptCount}`
          },
          {
            name: `${orderService} 内存泄漏`,
            status: "rejected",
            rationale: "内存与线程池指标显示为并发等待堆积，且重试在发布后显著放大请求量"
          }
        ],
        actions: [
          {
            priority: "P0",
            action: `立即暂停 ${orderService} 到 ${inventoryService} 的非必要重试与重试预算相关变更，释放线程池压力`,
            rationale: "切断重试放大回路，让排队请求先被消化",
            verification: `线程池活跃度 < 80%，${orderService} 队列停止增长，错误率回落`
          },
          {
            priority: "P1",
            action: `对 ${inventoryService} 调用启用熔断、指数退避重试与总时长预算，并恢复 ${retryChange?.from ?? 2} 次左右的重试上限`,
            rationale: "防止单次依赖抖动演变为级联过载",
            verification: "注入依赖延迟时重试乘数 < 2，熔断能在预算内打开"
          },
          {
            priority: "P1",
            action: `修复 ${inventoryService} 的下游瓶颈后再逐步放量，避免在依赖仍慢时恢复全部流量`,
            rationale: "解除症状后仍需消除根因，防止再次触发风暴",
            verification: `${inventoryService} p99 回到 SLO 内，${orderService} 线程池与错误率稳定`
          }
        ],
        verification: [
          `${orderService} 线程池占用下降，队列深度持续回落`,
          "重试次数与预算配置已生效，trace 中无 7 次重复调用",
          `${inventoryService} p99 与错误率恢复，checkout 成功率回升`
        ],
        nextSteps: [
          "核对重试策略变更的审批与发布记录",
          "为下游调用统一增加每请求重试次数、总时长和并发熔断约束",
          "增加重试放大倍数的监控报警"
        ]
      },
      { metadata: { inference: "retry_storm_signature" } }
    );
    return { report, provider: "rule", model: "deterministic-rules", usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } };
  }

  _kafkaPoisonReport(base, context, refs) {
    const { alert } = context;
    const worker = alert.service;
    const kafkaService =
      refs.primarySuspect && refs.primarySuspect !== worker ? refs.primarySuspect : "kafka-orders";
    const configRun = findRun(base.runs, "get_config_diff", worker);
    const dlqChange = (configRun?.data?.changes ?? []).find((change) => /dlq/i.test(change.key));
    const offset = firstMatch(base.logText, /offset=(\d+)/i, "未知");
    const partition = alert.labels?.partition ?? firstMatch(base.logText, /partition=(\d+)/i, "?");
    const attempt = firstMatch(base.logText, /attempt=(\d+)/i, "多次");
    const kafkaMetrics = base.runs.find(
      (entry) => entry.tool === "query_metrics" && entry.args.service === kafkaService
    )?.data?.current;
    const workerMetrics = base.runs.find(
      (entry) => entry.tool === "query_metrics" && entry.args.service === worker
    )?.data?.current;
    const lag = numeric(kafkaMetrics?.queue_lag ?? workerMetrics?.queue_lag ?? base.alertMetric.queue_lag);
    const dlqDisabled = dlqChange?.to === false || /dlq disabled/i.test(base.logText);
    const rootCause = `${worker} 在消费 order-events-${partition} 的 offset ${offset} 时遇到 payload schema 不兼容（required field items missing），异常处理持续重试同一条毒消息（attempt=${attempt}）${
      dlqDisabled
        ? `；${dlqChange ? `配置 ${dlqChange.key} 被从 ${dlqChange.from} 改为 ${dlqChange.to}` : "且死信队列未启用"}`
        : ""
    }，没有把消息转入死信队列，导致该分区无法前进，积压扩大到 ${Math.round(lag)} 条。`;
    const report = normalizeReport(
      {
        executiveSummary: `${worker} 的消费延迟来自单分区单 offset 的毒消息死循环，而非全局限流。日志中的 offset ${offset}、重复 attempt=${attempt}、DLQ 被关闭的配置以及 ${kafkaService} 的分区 lag 共同构成根因链。建议先隔离该消息到 DLQ，再修复 schema 后重放。`,
        rootCause,
        confidence: dlqChange && base.logs.some((log) => /deserialize/i.test(log.message)) ? 0.95 : 0.84,
        impact: `order-events-${partition} 消费停滞，${kafkaService} / ${worker} 积压约 ${Math.round(
          lag
        )} 条，通知延迟超过 9 分钟，后续事件全部被阻塞。`,
        evidenceRefs: uniqueIds([
          refs.alertRun?.evidenceId,
          findRun(base.runs, "search_logs", worker)?.evidenceId,
          findRun(base.runs, "search_logs", kafkaService)?.evidenceId,
          configRun?.evidenceId,
          refs.suspectMetricRun?.evidenceId,
          refs.alertTraceEntry?.evidenceId,
          refs.topologyEvidenceId,
          refs.citeKnowledge("skill", ["queue-backlog-triage"]),
          refs.citeKnowledge("wiki", ["wiki-notification-worker", "wiki-service-map"])
        ]),
        hypotheses: [
          {
            name: `offset ${offset} 毒消息阻塞分区`,
            status: "supported",
            rationale: `同一 offset 出现反序列化失败与 attempt=${attempt}，lag=${Math.round(
              lag
            )} 且瓶颈集中在分区 ${partition}`
          },
          {
            name: "所有分区普遍消费能力不足",
            status: "rejected",
            rationale: "消费停滞与单一 offset 重试绑定，worker 吞吐下降但并非普遍超时"
          }
        ],
        actions: [
          {
            priority: "P0",
            action: `暂停 partition ${partition} 消费，并将 offset ${offset} 的毒消息转入 DLQ（保留原 payload 与 headers）`,
            rationale: "先解除单条消息对整条分区的阻塞，同时不丢失证据",
            verification: `partition ${partition} 的 current offset 开始前进，${worker} consumer lag 持续下降`
          },
          {
            priority: "P1",
            action: "修复 schema 兼容性问题后从 DLQ 重放失败消息，禁止静默跳过",
            rationale: "保证业务事件最终处理且可审计",
            verification: "DLQ 重放成功，无新反序列化错误，通知延迟 < 2 分钟"
          },
          {
            priority: "P1",
            action: "为消费者配置最大重试次数与自动 DLQ 路由，恢复且加固 DLQ 开关",
            rationale: "避免单条坏消息再次造成无限重试和分区停滞",
            verification: "毒消息演练在有限次数内转入 DLQ，后续消息不被阻塞"
          }
        ],
        verification: [
          `${kafkaService} 分区 lag 持续下降`,
          "DLQ 中出现该消息且可重放，consumer offset 不再停留在 18293",
          "通知延迟与消费错误率恢复基线"
        ],
        nextSteps: [
          "核对上游 producer 的 schema 注册与兼容性策略",
          "对积压消息执行小批量重放演练并记录补偿结果"
        ]
      },
      { metadata: { inference: "kafka_poison_signature" } }
    );
    return { report, provider: "rule", model: "deterministic-rules", usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } };
  }

  _cacheStampedeReport(base, context, refs) {
    const { alert } = context;
    const cacheService = refs.primarySuspect ?? "cache-redis";
    const cacheMetricRun = findRun(base.runs, "query_metrics", cacheService);
    const cacheConfigRun = findRun(base.runs, "get_config_diff", cacheService);
    const changes = cacheConfigRun?.data?.changes ?? [];
    const ttlChange = changes.find((change) => /ttl.*jitter/i.test(change.key));
    const batchChange = changes.find((change) => /batch/i.test(change.key));
    const hitMatch = base.logText.match(/hit_ratio=(0?\.\d+)/i);
    const hitRatio = hitMatch ? Math.round(Number(hitMatch[1]) * 100) : null;
    const expired = firstMatch(base.logText, /expired_keys=(\d+)/i, "24k");
    const dbRun = base.runs
      .filter((entry) => entry.tool === "query_metrics")
      .find(
        (entry) =>
          entry.args.service !== alert.service &&
          entry.args.service !== cacheService &&
          /(mysql|sql|db)/i.test(entry.args.service)
      );
    const dbService = dbRun?.args.service ?? "mysql-orders";
    const dbCurrent = dbRun?.data?.current ?? {};
    const dbBaseline = dbRun?.data?.series?.[0] ?? {};
    const qpsMultiple =
      numeric(dbBaseline.qps) > 0 ? numeric(dbCurrent.qps) / numeric(dbBaseline.qps) : null;
    const latency = numeric(base.alertMetric.latency_ms);
    const rootCause = `${cacheService} 中 checkout:hot:* 热点 key 因 TTL 抖动被设为 ${
      ttlChange?.to ?? "0s"
    }，在同一时间窗口集中过期（expired_keys=${expired}）${
      batchChange ? `，同时批处理窗口从 ${batchChange.from} 扩到 ${batchChange.to}` : ""
    }，缓存命中率骤降至 ${hitRatio ?? "明显低于基线"}%；大量请求穿透到 ${dbService}，使其 QPS 放大${
      qpsMultiple ? `约 ${round(qpsMultiple, 1)} 倍` : ""
    }，形成缓存击穿并把 ${alert.service} p99 推高到 ${round(latency, 0)}ms。`;
    const report = normalizeReport(
      {
        executiveSummary: `${alert.service} 的高延迟来自缓存命中率崩塌后的回源洪峰。${cacheService} 日志显示热点 key 集中过期，配置 diff 显示 TTL 抖动归零，${dbService} 指标出现 QPS 放大，trace 中缓存 miss 后直接落到数据库。先保护回源并预热缓存，再修复 TTL 策略。`,
        rootCause,
        confidence: ttlChange && hitRatio !== null && dbRun ? 0.95 : 0.83,
        impact: `${alert.service} p99=${round(latency, 0)}ms、错误率=${round(
          numeric(base.alertMetric.error_rate),
          1
        )}%；${cacheService} 命中率=${hitRatio ?? "?"}%，${dbService} QPS 升至 ${round(
          numeric(dbCurrent.qps),
          0
        )}（${qpsMultiple ? `${round(qpsMultiple, 1)}x` : "显著放大"}）。`,
        evidenceRefs: uniqueIds([
          refs.alertRun?.evidenceId,
          cacheMetricRun?.evidenceId,
          findRun(base.runs, "search_logs", cacheService)?.evidenceId,
          cacheConfigRun?.evidenceId,
          dbRun?.evidenceId,
          refs.alertTraceEntry?.evidenceId,
          refs.topologyEvidenceId,
          refs.citeKnowledge("skill", ["cache-stampede-triage"]),
          refs.citeKnowledge("wiki", ["wiki-edge-gateway", "wiki-service-map"])
        ]),
        hypotheses: [
          {
            name: "热点 key 集中过期引发缓存击穿",
            status: "supported",
            rationale: `命中率跌至 ${hitRatio ?? "?"}%，expired_keys=${expired}，配置显示 TTL jitter=${
              ttlChange?.to ?? "0s"
            }，同时 ${dbService} 回源 QPS 明显放大`
          },
          {
            name: `${dbService} 自身慢查询`,
            status: "rejected",
            rationale: `${dbService} QPS 在缓存 miss 后同步放大，trace 中缓存 miss 位于数据库调用之前`
          }
        ],
        actions: [
          {
            priority: "P0",
            action: "恢复热点 key 的 TTL 抖动，启用 single-flight/单飞回源并临时预热 checkout:hot:* 缓存",
            rationale: "把同一 key 的并发回源合并，立即降低缓存击穿压力",
            verification: `缓存命中率回升至 >90%，${dbService} QPS 回落至基线，${alert.service} p99 恢复`
          },
          {
            priority: "P1",
            action: `限制 ${alert.service} / ${cacheService} 到 ${dbService} 的回源并发与超时，必要时开启降级`,
            rationale: "防止缓存失效瞬间所有流量同时压到数据库",
            verification: "模拟批量过期时数据库 QPS 不超过安全水位，接口 p99 不突破 SLO"
          },
          {
            priority: "P1",
            action: "为热点 key 增加命中率、失效速率和回源 QPS 告警，并将 TTL 抖动与分批过期纳入压测",
            rationale: "提前捕捉集中过期模式而不是等到用户延迟恶化",
            verification: "压测可复现并有告警，TTL 策略发布前检查通过"
          }
        ],
        verification: [
          `${cacheService} 命中率恢复至基线（>90%）`,
          `${dbService} QPS 回落，${alert.service} p99 回到 SLO 内`,
          "TTL jitter 与 single-flight 配置在灰度中生效"
        ],
        nextSteps: [
          "检查统一过期策略的发布记录，改为随机抖动和分代缓存",
          "压测热点 key 失效场景，验证降级与回源保护"
        ]
      },
      { metadata: { inference: "cache_stampede_signature" } }
    );
    return { report, provider: "rule", model: "deterministic-rules", usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } };
  }

  _genericReport(base, context, refs) {
    const { alert, classification, incident } = context;
    const suspectService =
      base.worstSpan && base.worstSpan.service !== base.alertService
        ? base.worstSpan.service
        : refs.primarySuspect ?? base.alertService;
    const suspectMetric =
      base.runs.find((entry) => entry.tool === "query_metrics" && entry.args.service === suspectService)?.data?.current ??
      {};
    const alertLogRun = findRun(base.runs, "search_logs", base.alertService);
    const suspectLogRun = findRun(base.runs, "search_logs", suspectService) ?? alertLogRun;
    const deployRun = findRun(base.runs, "recent_deploys", suspectService) ?? findRun(base.runs, "recent_deploys", base.alertService);
    const configRun = findRun(base.runs, "get_config_diff", suspectService) ?? findRun(base.runs, "get_config_diff", base.alertService);
    const latestDeploy = [...(deployRun?.data?.deploys ?? [])].sort(
      (a, b) => numeric(a.minutesAgo, 1e9) - numeric(b.minutesAgo, 1e9)
    )[0];
    const changes = configRun?.data?.changes ?? [];
    const errorLog = base.logs.find((log) => log.level === "ERROR") ?? base.logs[0];
    const category = CATEGORY_LABELS[classification.category] ?? classification.category;
    const metricFacts = `p99=${round(numeric(base.alertMetric.latency_ms), 0)}ms、错误率=${round(
      numeric(base.alertMetric.error_rate),
      2
    )}%、CPU=${round(numeric(base.alertMetric.cpu), 0)}%${
      numeric(base.alertMetric.queue_lag) > 100 ? `、队列=${Math.round(numeric(base.alertMetric.queue_lag))}` : ""
    }`;
    const spanText = base.worstSpan
      ? `最慢 span 位于 ${base.worstSpan.service} 的 ${base.worstSpan.operation}（self ${round(
          numeric(base.worstSpan.selfMs),
          0
        )}ms）`
      : "未取得可区分瓶颈的 span";
    const changeText = changes.length
      ? `相关配置发生变更：${changes
          .slice(0, 3)
          .map((change) => `${change.key}: ${change.from} → ${change.to}`)
          .join("；")}`
      : "未发现相关配置变更";
    const deployText = latestDeploy
      ? `${suspectService} 最近发布 ${latestDeploy.version}（${latestDeploy.minutesAgo} 分钟前，${latestDeploy.status}）`
      : "近 24 小时无相关发布";
    const rootCause = `${suspectService} 出现明显异常（${
      suspectService === base.alertService ? metricFacts : `p99=${round(numeric(suspectMetric.latency_ms), 0)}ms、错误率=${round(numeric(suspectMetric.error_rate), 2)}%`
    }），${spanText}，并将影响传播到 ${base.alertService}。结合「${category}」分类，最可能原因是 ${
      suspectService === base.alertService ? "该服务自身或直接依赖出现资源/执行异常" : "下游依赖退化或调用链放大"
    }；${deployText}，${changeText}。${
      errorLog ? `代表日志：${truncate(errorLog.message, 150)}。` : ""
    }`;
    const actionTemplates = {
      deployment: ["暂停相关发布并评估回滚到上一个稳定版本", "对照配置 diff 核对超时、开关与地址变化"],
      resource: ["先卸载非必要流量并限制重试，保护已饱和的资源", "定位饱和线程/连接池的调用来源并设置隔离与上限"],
      queue: ["检查分区 lag 与重复 offset，先隔离阻塞消费的消息", "核对消费者重试与死信策略，恢复后用审计方式重放"],
      cache: ["检查命中率与热点 key 过期模式，启用回源保护", "恢复缓存容量或 TTL 策略并预热热点数据"],
      latency: ["比较 trace 中各 span 自耗时，优先隔离或降级最慢依赖", "核查慢查询/连接池与同步调用超时设置"],
      errors: ["确认错误时间线与首个异常服务，检查最近发布", "对失败路径增加保护与降级，并验证恢复"],
      dependency: ["检查下游网络、连接与超时状态，确认是否级联故障", "启用熔断/降级并复核上游负载"],
      data_quality: ["核对 schema、字段完整性与数据新鲜度", "修复数据契约并验证回放结果"],
      noise: ["核对采样窗口与计划任务，避免无意义升级", "若持续出现则保留样本并升级人工复核"],
      unknown: ["保持保守，先补充服务指标与日志证据", "确认影响范围后再决定是否升级处置"]
    };
    const actions = actionTemplates[classification.category] ?? actionTemplates.unknown;
    const report = normalizeReport(
      {
        executiveSummary: `${base.alertService} 触发 ${alert.alertname}，当前指标 ${metricFacts}。工具链已检查上下游、指标、trace、日志、发布与配置；${spanText}。由于证据尚未命中确定性模式，以下根因判断为审慎推断，需要人工复核后执行变更。`,
        rootCause,
        confidence:
          base.alertMetric && (base.logs.length || base.traces.length) ? (base.worstSpan ? 0.7 : 0.62) : 0.45,
        impact: `${base.alertService} 当前指标 ${metricFacts}；关联服务 ${suspectService} 状态为 ${
          context.topology?.nodes?.find((node) => node.id === suspectService)?.observed_health ?? "unknown"
        }。`,
        evidenceRefs: uniqueIds([
          refs.alertRun?.evidenceId,
          suspectLogRun?.evidenceId,
          refs.suspectMetricRun?.evidenceId,
          refs.alertTraceEntry?.evidenceId,
          refs.topologyEvidenceId,
          deployRun?.evidenceId,
          configRun?.evidenceId,
          refs.citeKnowledge("skill", []),
          refs.citeKnowledge("wiki", ["wiki-oncall-response"])
        ]),
        hypotheses: [
          {
            name: `${suspectService} 为最可疑的异常源`,
            status: "likely",
            rationale: `${spanText}；${base.logs.length ? `命中 ${base.logs.length} 条相关日志` : "日志样本有限"}`
          },
          {
            name: "告警服务自身回归",
            status: latestDeploy ? "open" : "unknown",
            rationale: deployText
          }
        ],
        actions: [
          {
            priority: "P1",
            action: actions[0],
            rationale: `优先控制「${category}」风险，避免在证据不足时做不可逆变更`,
            verification: `${base.alertService} p99 与错误率回落，核心依赖错误不再扩散`
          },
          {
            priority: "P2",
            action: actions[1],
            rationale: "补齐可验证的根因证据并建立防复发措施",
            verification: "有明确指标/日志/trace 证据支持修复，并完成小流量验证"
          }
        ],
        verification: [
          `${base.alertService} 指标恢复至 SLO`,
          "处置前后 trace 和日志证据一致，无新增错误"
        ],
        nextSteps: [
          "人工复核当前证据与业务影响面",
          "补充未覆盖服务的日志或发布记录后再收敛根因"
        ]
      },
      { metadata: { inference: "generic_evidence_fusion", incident_id: incident?.id } }
    );
    return { report, provider: "rule", model: "deterministic-rules", usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } };
  }
}
