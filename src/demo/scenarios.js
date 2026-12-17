import topologyConfig from "../../config/topology.json" with { type: "json" };

const NODE_BASE = {
  "edge-gateway": { latency_ms: 46, error_rate: 0.12, cpu: 28, memory: 44, queue_lag: 0, qps: 4200 },
  "checkout-api": { latency_ms: 168, error_rate: 0.24, cpu: 41, memory: 57, queue_lag: 0, qps: 1850 },
  "order-service": { latency_ms: 122, error_rate: 0.18, cpu: 38, memory: 61, queue_lag: 0, qps: 1320 },
  "inventory-service": { latency_ms: 84, error_rate: 0.11, cpu: 34, memory: 52, queue_lag: 0, qps: 2140 },
  "payment-service": { latency_ms: 146, error_rate: 0.32, cpu: 36, memory: 55, queue_lag: 0, qps: 960 },
  "cache-redis": { latency_ms: 4.2, error_rate: 0.02, cpu: 27, memory: 49, queue_lag: 0, qps: 16400 },
  "mysql-orders": { latency_ms: 18, error_rate: 0.03, cpu: 39, memory: 63, queue_lag: 0, qps: 780 },
  "kafka-orders": { latency_ms: 24, error_rate: 0.04, cpu: 31, memory: 48, queue_lag: 46, qps: 890 },
  "notification-worker": { latency_ms: 132, error_rate: 0.2, cpu: 23, memory: 50, queue_lag: 46, qps: 410 }
};

const SCENARIO_LIST = [
  {
    id: "slow-query",
    label: "慢查询拖垮 Checkout",
    description: "mysql-orders 缺失复合索引，checkout-api p99 飙升。",
    severity: "critical",
    category: "latency",
    alert: {
      source: "prometheus",
      service: "checkout-api",
      alertname: "CheckoutP99LatencyHigh",
      severity: "critical",
      message: "checkout-api p99 latency is 2.45s (SLO 0.80s) for 5m; 18% requests exceed 1s.",
      labels: { env: "prod", region: "cn-sh", team: "checkout", signal: "p99_latency" }
    },
    fault: {
      primary: "mysql-orders",
      affected: ["edge-gateway", "checkout-api", "mysql-orders"],
      title: "Checkout API p99 latency breach",
      rootCause:
        "mysql-orders 在执行 orders_lookup 查询时未命中 (user_id, created_at) 复合索引，触发大范围全表扫描与回表；checkout-api 的同步查询将延迟放大，最终导致 p99 突破 SLO。",
      impact: "结算接口 p99 达到 2.45s，约 18% 请求超过 1s，下单转化出现明显衰减。",
      confidence: 0.94,
      actions: [
        "在低峰期使用 online DDL 为 orders(user_id, created_at) 增加复合索引",
        "观察 mysql-orders 慢查询与 checkout-api p99 恢复情况",
        "对订单列表查询增加超时和降级缓存，避免单次慢查询拖垮同步链路"
      ],
      nextSteps: [
        "回放过去 24 小时慢查询，确认没有其他同类查询",
        "将缺少索引的数据库查询加入发布前 SQL review 检查"
      ]
    },
    metrics: {
      "edge-gateway": { latency_ms: 510, error_rate: 1.4, cpu: 46, memory: 48, qps: 4190 },
      "checkout-api": { latency_ms: 2450, error_rate: 2.8, cpu: 76, memory: 62, qps: 1720 },
      "mysql-orders": { latency_ms: 2120, error_rate: 0.2, cpu: 91, memory: 68, qps: 960 }
    },
    signals: {
      "checkout-api": ["p99=2450ms", "error_rate=2.8%", "no recent deployment"],
      "mysql-orders": ["slow_queries/min=184", "cpu=91%", "rows_examined=482k/query"]
    },
    logs: {
      "checkout-api": [
        {
          tsOffsetSec: -210,
          level: "WARN",
          message:
            "Slow order lookup: duration=2120ms rows_examined=482000 plan=ALL key=null query=SELECT id,status,total FROM orders WHERE user_id=? ORDER BY created_at DESC LIMIT 20"
        },
        {
          tsOffsetSec: -95,
          level: "ERROR",
          message: "Upstream timeout while calling mysql-orders: read timeout after 2000ms"
        }
      ],
      "mysql-orders": [
        {
          tsOffsetSec: -230,
          level: "WARN",
          message:
            "[Warning] Using filesort; table=orders possible_keys=PRIMARY key=NULL rows=482310 Extra=Using where; Using filesort"
        },
        {
          tsOffsetSec: -140,
          level: "WARN",
          message: "Slow query time=2.12s lock_time=0.00s rows_sent=20 rows_examined=482000"
        }
      ],
      "edge-gateway": [
        {
          tsOffsetSec: -180,
          level: "WARN",
          message: "Upstream latency budget exceeded route=/api/checkout upstream=checkout-api p99=2.45s"
        }
      ]
    },
    traces: {
      "checkout-api": [
        {
          traceId: "tr-7fd2ca91",
          rootService: "edge-gateway",
          operation: "GET /api/checkout",
          durationMs: 2486,
          error: false,
          spans: [
            { service: "edge-gateway", operation: "GET /api/checkout", selfMs: 42 },
            { service: "checkout-api", operation: "POST /orders/preview", selfMs: 168 },
            {
              service: "mysql-orders",
              operation: "SELECT ... FROM orders WHERE user_id=? ORDER BY created_at DESC LIMIT 20",
              selfMs: 2120,
              attributes: { plan: "ALL", key: null, rows_examined: 482000 }
            }
          ]
        }
      ]
    },
    deploys: {
      "checkout-api": [
        { service: "checkout-api", version: "v4.18.2", deployedAtOffsetMin: -380, status: "success" }
      ],
      "mysql-orders": [
        { service: "mysql-orders", version: "schema-2026.12.09", deployedAtOffsetMin: -7800, status: "success" }
      ]
    },
    configDiffs: {},
    expected: {
      category: "latency",
      rootCauseTerms: ["mysql-orders", "索引", "全表扫描"],
      supportingSources: ["metrics", "trace", "logs"],
      prioritizedActionTerms: ["索引", "online DDL", "验证"]
    }
  },
  {
    id: "bad-canary",
    label: "错误发布击穿 Payment",
    description: "payment-service 灰度为 v2.18.3 后错误率飙升。",
    severity: "critical",
    category: "deployment",
    alert: {
      source: "prometheus",
      service: "payment-service",
      alertname: "Payment5xxRateHigh",
      severity: "critical",
      message: "payment-service 5xx rate 16.8% after canary rollout; checkout failures rising.",
      labels: { env: "prod", region: "cn-sh", team: "payments", release: "payment-service@2.18.3" }
    },
    fault: {
      primary: "payment-service",
      affected: ["edge-gateway", "checkout-api", "payment-service"],
      title: "Payment canary regression",
      rootCause:
        "payment-service v2.18.3 的错误灰度配置将上游超时从 1200ms 缩短到 50ms，并替换了失效的网关地址，导致灰度实例大面积连接超时和 5xx。",
      impact: "支付授权 5xx 达到 16.8%，checkout-api 失败率升至 11.2%，约 9 分钟内支付成功率下降。",
      confidence: 0.96,
      actions: [
        "立即将 payment-service 灰度流量切回 v2.18.2 并暂停 rollout",
        "验证支付成功率和上游超时恢复后再重新灰度",
        "在发布流水线增加关键配置 diff 与 5xx 自动回滚门槛"
      ],
      nextSteps: [
        "审计 v2.18.3 的配置注入来源，确认不是 Secret 引错环境",
        "为该发布补充 1% 小流量 canary 与 5 分钟观察窗口"
      ]
    },
    metrics: {
      "edge-gateway": { latency_ms: 620, error_rate: 7.4, cpu: 42, memory: 46, qps: 4150 },
      "checkout-api": { latency_ms: 1160, error_rate: 11.2, cpu: 57, memory: 60, qps: 1640 },
      "payment-service": { latency_ms: 1980, error_rate: 16.8, cpu: 39, memory: 58, qps: 870 }
    },
    signals: {
      "payment-service": ["5xx=16.8%", "canary v2.18.3", "deployed 8m ago", "connection refused spikes"],
      "checkout-api": ["downstream payment errors propagated"]
    },
    logs: {
      "payment-service": [
        {
          tsOffsetSec: -460,
          level: "INFO",
          message: "Canary rollout started service=payment-service version=v2.18.3 traffic=20%"
        },
        {
          tsOffsetSec: -310,
          level: "ERROR",
          message: "Upstream dial tcp 10.42.17.19:8443: connect: connection refused timeout_ms=50"
        },
        {
          tsOffsetSec: -130,
          level: "ERROR",
          message: "Payment authorization failed status=502 route=/pay/authorize trace=tr-pay-901"
        }
      ],
      "checkout-api": [
        {
          tsOffsetSec: -120,
          level: "ERROR",
          message: "Downstream payment-service returned 5xx, failing checkout request"
        }
      ]
    },
    traces: {
      "payment-service": [
        {
          traceId: "tr-pay-901",
          rootService: "edge-gateway",
          operation: "POST /api/checkout",
          durationMs: 2034,
          error: true,
          spans: [
            { service: "edge-gateway", operation: "POST /api/checkout", selfMs: 38 },
            { service: "checkout-api", operation: "POST /orders", selfMs: 191 },
            {
              service: "payment-service",
              operation: "POST /pay/authorize",
              selfMs: 1805,
              attributes: { error: "connection_refused", version: "v2.18.3", timeout_ms: 50 }
            }
          ]
        }
      ]
    },
    deploys: {
      "payment-service": [
        {
          service: "payment-service",
          version: "v2.18.3",
          deployedAtOffsetMin: -8,
          status: "canary",
          operator: "release-bot",
          commit: "a83f9c2"
        },
        { service: "payment-service", version: "v2.18.2", deployedAtOffsetMin: -4320, status: "stable" }
      ],
      "checkout-api": [
        { service: "checkout-api", version: "v4.18.2", deployedAtOffsetMin: -380, status: "success" }
      ]
    },
    configDiffs: {
      "payment-service": {
        service: "payment-service",
        source: "deployment:payment-service@v2.18.3",
        changedAtOffsetMin: -8,
        changes: [
          { key: "payment.upstream.timeout_ms", from: 1200, to: 50 },
          { key: "payment.upstream.base_url", from: "https://pay-gw.internal:8443", to: "https://pay-gw-old.internal:8443" }
        ]
      }
    },
    expected: {
      category: "deployment",
      rootCauseTerms: ["v2.18.3", "timeout", "回滚"],
      supportingSources: ["metrics", "logs", "deploy", "config"],
      prioritizedActionTerms: ["回滚", "v2.18.2", "灰度"]
    }
  },
  {
    id: "retry-storm",
    label: "级联超时触发重试风暴",
    description: "inventory-service 变慢，order-service 无预算重试导致线程池耗尽。",
    severity: "critical",
    category: "resource",
    alert: {
      source: "prometheus",
      service: "order-service",
      alertname: "OrderThreadPoolExhausted",
      severity: "critical",
      message: "order-service active thread pool at 100%, request queue growing, 429s increasing.",
      labels: { env: "prod", region: "cn-sh", team: "orders" }
    },
    fault: {
      primary: "inventory-service",
      affected: ["checkout-api", "order-service", "inventory-service"],
      title: "Retry storm exhausts order workers",
      rootCause:
        "inventory-service 的下游依赖变慢使 p99 升至 5.1s；order-service 新上线的重试策略缺少重试预算和退避，在超时后放大 7 倍请求，最终耗尽线程池并形成级联拥塞。",
      impact: "order-service 线程池占用 100%，排队请求超过 18k，checkout 成功率下降 14%。",
      confidence: 0.92,
      actions: [
        "先暂停 order-service 的非必要重试并释放线程池压力",
        "对 inventory-service 调用启用 circuit breaker 与指数退避",
        "恢复库存依赖后再逐步放量，并设置重试预算上限"
      ],
      nextSteps: [
        "检查重试策略变更是否来自最新配置发布",
        "为下游调用增加每请求重试次数、总时长和并发熔断约束"
      ]
    },
    metrics: {
      "checkout-api": { latency_ms: 1420, error_rate: 14.0, cpu: 62, memory: 63, qps: 1710 },
      "order-service": { latency_ms: 3600, error_rate: 22.4, cpu: 93, memory: 74, qps: 2180 },
      "inventory-service": { latency_ms: 5120, error_rate: 4.8, cpu: 72, memory: 59, qps: 3220 }
    },
    signals: {
      "order-service": ["thread_pool_active=100%", "queue_depth=18420", "retry_attempts=7x"],
      "inventory-service": ["p99=5120ms", "connection_reset=4.8%"]
    },
    logs: {
      "order-service": [
        {
          tsOffsetSec: -280,
          level: "WARN",
          message: "ThreadPoolExecutor queue depth=18420 active=128/128; inventory timeout, retry_attempt=7"
        },
        {
          tsOffsetSec: -170,
          level: "ERROR",
          message: "Retry budget disabled for inventory-client; total wait budget exceeded, falling back to retry"
        }
      ],
      "inventory-service": [
        {
          tsOffsetSec: -420,
          level: "WARN",
          message: "Downstream stock-db p99=4.7s, connection reset ratio=4.8%, inflight=940"
        },
        {
          tsOffsetSec: -190,
          level: "ERROR",
          message: "Request deadline exceeded after 5000ms"
        }
      ]
    },
    traces: {
      "order-service": [
        {
          traceId: "tr-retry-31b",
          rootService: "edge-gateway",
          operation: "POST /api/orders",
          durationMs: 3780,
          error: true,
          spans: [
            { service: "edge-gateway", operation: "POST /api/orders", selfMs: 44 },
            { service: "checkout-api", operation: "POST /orders", selfMs: 220 },
            { service: "order-service", operation: "reserve-stock", selfMs: 610 },
            { service: "inventory-service", operation: "POST /stock/reserve", selfMs: 2710, attributes: { retry_of: "span-17", attempt: 7 } }
          ]
        }
      ]
    },
    deploys: {
      "order-service": [
        { service: "order-service", version: "v9.7.0", deployedAtOffsetMin: -34, status: "success", note: "retry policy refactor" }
      ],
      "inventory-service": [
        { service: "inventory-service", version: "v3.11.4", deployedAtOffsetMin: -3900, status: "success" }
      ]
    },
    configDiffs: {
      "order-service": {
        service: "order-service",
        source: "deployment:order-service@v9.7.0",
        changedAtOffsetMin: -34,
        changes: [
          { key: "inventory.retry.max_attempts", from: 2, to: 7 },
          { key: "inventory.retry.budget", from: "300ms/request", to: "disabled" }
        ]
      }
    },
    expected: {
      category: "resource",
      rootCauseTerms: ["inventory-service", "重试", "线程池"],
      supportingSources: ["metrics", "trace", "logs", "config"],
      prioritizedActionTerms: ["暂停", "重试", "熔断"]
    }
  },
  {
    id: "kafka-poison",
    label: "Kafka 毒消息阻塞通知",
    description: "notification-worker 对同一 offset 无限重试，消费延迟持续增长。",
    severity: "high",
    category: "queue",
    alert: {
      source: "prometheus",
      service: "notification-worker",
      alertname: "NotificationConsumerLagGrowing",
      severity: "high",
      message: "notification-worker lag is 42,180 and growing; partition order-events-3 is stuck.",
      labels: { env: "prod", region: "cn-sh", team: "growth", partition: "3" }
    },
    fault: {
      primary: "notification-worker",
      affected: ["kafka-orders", "notification-worker"],
      title: "Poison message blocks notification consumer",
      rootCause:
        "notification-worker 在消费 order-events-3 的 offset 18293 时遇到 payload schema 不兼容，异常处理不断重试同一条消息且未配置死信队列，阻塞了后续全部事件。",
      impact: "通知消费延迟升到 42,180 条，订单完成和支付成功通知最长延迟超过 9 分钟。",
      confidence: 0.95,
      actions: [
        "暂停 partition 3 消费并将 offset 18293 的消息转入 DLQ",
        "修复 schema 兼容性后从 DLQ 重放，而不是跳过消息",
        "为消费异常增加最大重试次数和自动 DLQ 路由"
      ],
      nextSteps: [
        "核对上游 producer 的 schema 注册与兼容策略",
        "对积压消息做批量重放演练并记录补偿结果"
      ]
    },
    metrics: {
      "kafka-orders": { latency_ms: 132, error_rate: 0.1, cpu: 54, memory: 52, queue_lag: 42180, qps: 1010 },
      "notification-worker": { latency_ms: 890, error_rate: 7.9, cpu: 38, memory: 54, queue_lag: 42180, qps: 94 }
    },
    signals: {
      "notification-worker": ["consumer_lag=42180", "same_offset_retries=38", "partition=3"],
      "kafka-orders": ["partition_3_lag_growing", "throughput_down"]
    },
    logs: {
      "notification-worker": [
        {
          tsOffsetSec: -360,
          level: "ERROR",
          message: "Failed to deserialize order event at partition=3 offset=18293 event_id=evt_bad_payload schema_version=9: required field items missing"
        },
        {
          tsOffsetSec: -120,
          level: "ERROR",
          message: "Retrying same message offset=18293 attempt=38; DLQ disabled; consumer paused at offset"
        }
      ],
      "kafka-orders": [
        {
          tsOffsetSec: -200,
          level: "WARN",
          message: "Consumer group notifications lag=42180 partition=3 current_offset=18293 latest_offset=60473"
        }
      ]
    },
    traces: {
      "notification-worker": [
        {
          traceId: "tr-consume-18293",
          rootService: "kafka-orders",
          operation: "consume order-events-3",
          durationMs: 940,
          error: true,
          spans: [
            { service: "kafka-orders", operation: "deliver batch", selfMs: 16 },
            { service: "notification-worker", operation: "deserialize event", selfMs: 890, attributes: { offset: 18293, attempt: 38, dlq: false } }
          ]
        }
      ]
    },
    deploys: {
      "notification-worker": [
        { service: "notification-worker", version: "v2.6.1", deployedAtOffsetMin: -190, status: "success" }
      ]
    },
    configDiffs: {
      "notification-worker": {
        service: "notification-worker",
        source: "runtime config",
        changedAtOffsetMin: -190,
        changes: [{ key: "consumer.dlq.enabled", from: true, to: false }]
      }
    },
    expected: {
      category: "queue",
      rootCauseTerms: ["offset 18293", "毒消息", "死信"],
      supportingSources: ["metrics", "logs", "trace"],
      prioritizedActionTerms: ["DLQ", "暂停", "重放"]
    }
  },
  {
    id: "cache-stampede",
    label: "缓存集中过期引发击穿",
    description: "redis 热点 key 批量过期，Gateway 与 Checkout 延迟升高。",
    severity: "critical",
    category: "cache",
    alert: {
      source: "prometheus",
      service: "edge-gateway",
      alertname: "EdgeGatewayLatencyHigh",
      severity: "critical",
      message: "edge-gateway p99 latency 1.9s; checkout route cache hit ratio dropped to 41%.",
      labels: { env: "prod", region: "cn-sh", team: "platform", cache: "redis" }
    },
    fault: {
      primary: "cache-redis",
      affected: ["edge-gateway", "checkout-api", "cache-redis", "mysql-orders"],
      title: "Hot-key cache stampede",
      rootCause:
        "cache-redis 中 checkout:hot:* 热点 key 因统一 TTL 在同一分钟集中过期，缓存命中率从 96% 跌至 41%；大量请求穿透到 mysql-orders，形成缓存击穿并抬高 gateway 延迟。",
      impact: "edge-gateway p99 1.9s，cache 命中率 41%，订单查询 QPS 放大 5.6 倍。",
      confidence: 0.93,
      actions: [
        "对热点 key 启用分批 TTL 抖动并立即执行单飞回源",
        "临时预热 checkout:hot:* 缓存，限制穿透到 mysql-orders 的并发",
        "增加缓存命中率与热点 key 失效速率告警"
      ],
      nextSteps: [
        "检查统一过期策略的发布记录，改为随机抖动和分代缓存",
        "压测热点 key 失效场景，验证降级与回源保护"
      ]
    },
    metrics: {
      "edge-gateway": { latency_ms: 1900, error_rate: 3.2, cpu: 48, memory: 46, qps: 4380 },
      "checkout-api": { latency_ms: 1040, error_rate: 4.1, cpu: 61, memory: 59, qps: 1830 },
      "cache-redis": { latency_ms: 44, error_rate: 0.6, cpu: 64, memory: 71, qps: 9600 },
      "mysql-orders": { latency_ms: 710, error_rate: 0.8, cpu: 83, memory: 64, qps: 4410 }
    },
    signals: {
      "cache-redis": ["hit_ratio=41%", "evicted_keys=24k/min", "hot_key_mass_expire=checkout:hot:*"],
      "mysql-orders": ["query_qps=5.6x baseline", "cpu=83%"]
    },
    logs: {
      "cache-redis": [
        {
          tsOffsetSec: -240,
          level: "WARN",
          message: "Mass expiry detected keyspace=checkout:hot:* expired_keys=24810; hit_ratio=0.41"
        },
        {
          tsOffsetSec: -90,
          level: "WARN",
          message: "Hot key miss rate 59%; backend concurrency limit reached"
        }
      ],
      "edge-gateway": [
        {
          tsOffsetSec: -120,
          level: "WARN",
          message: "Route /api/checkout p99=1900ms cache_hit_ratio=0.41 origin_qps=4410"
        }
      ],
      "mysql-orders": [
        {
          tsOffsetSec: -110,
          level: "WARN",
          message: "Query QPS elevated to 5.6x baseline following cache miss burst"
        }
      ]
    },
    traces: {
      "edge-gateway": [
        {
          traceId: "tr-cache-8c21",
          rootService: "edge-gateway",
          operation: "GET /api/checkout/preview",
          durationMs: 1930,
          error: false,
          spans: [
            { service: "edge-gateway", operation: "GET /api/checkout/preview", selfMs: 46 },
            { service: "cache-redis", operation: "GET checkout:hot:user-291", selfMs: 28, attributes: { hit: false } },
            { service: "mysql-orders", operation: "SELECT ... FROM orders WHERE user_id=?", selfMs: 690 }
          ]
        }
      ]
    },
    deploys: {
      "cache-redis": [
        { service: "cache-redis", version: "ttl-policy-rev22", deployedAtOffsetMin: -52, status: "success" }
      ]
    },
    configDiffs: {
      "cache-redis": {
        service: "cache-redis",
        source: "configmap:cache-ttl-policy",
        changedAtOffsetMin: -52,
        changes: [
          { key: "checkout.hot_key.ttl_jitter", from: "0..900s", to: "0s" },
          { key: "checkout.hot_key.batch_size", from: "500", to: "5000" }
        ]
      }
    },
    expected: {
      category: "cache",
      rootCauseTerms: ["cache-redis", "热点 key", "集中过期", "击穿"],
      supportingSources: ["metrics", "trace", "logs", "config"],
      prioritizedActionTerms: ["TTL", "抖动", "预热", "单飞"]
    }
  },
  {
    id: "synthetic-noise",
    label: "夜间合成巡检噪声",
    description: "staging 合成探针单点抖动，应直接模板返回。",
    severity: "low",
    category: "noise",
    alert: {
      source: "synthetic-probe",
      service: "edge-gateway",
      alertname: "SyntheticProbeLatency",
      severity: "low",
      message: "Nightly synthetic probe from staging observed 1 sample above warning threshold.",
      labels: { env: "staging", team: "platform", probe: "nightly", scheduled: "02:00" }
    },
    fault: {
      primary: null,
      affected: [],
      title: "Synthetic probe jitter",
      rootCause: "合成探针单点抖动，无真实流量或用户影响。",
      impact: "无生产影响。",
      confidence: 0.99,
      actions: ["保持观察，不触发人工升级"],
      nextSteps: []
    },
    metrics: {},
    signals: {},
    logs: {},
    traces: {},
    deploys: {},
    configDiffs: {},
    expected: {
      category: "noise",
      rootCauseTerms: ["合成探针", "噪声"],
      supportingSources: [],
      prioritizedActionTerms: ["观察"]
    }
  }
];

export const SCENARIOS = Object.fromEntries(SCENARIO_LIST.map((scenario) => [scenario.id, scenario]));
export const SCENARIO_SUMMARIES = SCENARIO_LIST.map(({ id, label, description, severity, category }) => ({
  id,
  label,
  description,
  severity,
  category
}));

export const SERVICE_IDS = topologyConfig.nodes.map((node) => node.id);

function wave(index, base, amplitude = 0.035) {
  return Math.max(0, base * (1 + Math.sin(index * 0.9) * amplitude));
}

export function getActiveScenario(scenarioId) {
  return scenarioId ? SCENARIOS[scenarioId] ?? null : null;
}

export function baselineSnapshot(service, index = 0) {
  const base = NODE_BASE[service] ?? {
    latency_ms: 100,
    error_rate: 0.1,
    cpu: 30,
    memory: 50,
    queue_lag: 0,
    qps: 500
  };
  return {
    service,
    latency_ms: Number(wave(index, base.latency_ms).toFixed(2)),
    error_rate: Number(wave(index, base.error_rate, 0.06).toFixed(3)),
    cpu: Number(wave(index, base.cpu, 0.05).toFixed(2)),
    memory: Number(wave(index, base.memory, 0.02).toFixed(2)),
    queue_lag: Math.max(0, Math.round(wave(index, base.queue_lag, 0.08))),
    qps: Math.max(0, Math.round(wave(index, base.qps, 0.035)))
  };
}

export function currentMetrics(service, scenarioId = null) {
  const scenario = getActiveScenario(scenarioId);
  const base = { ...baselineSnapshot(service) };
  if (!scenario) return base;
  const override = scenario.metrics?.[service];
  if (!override) return base;
  return {
    ...base,
    ...override,
    service
  };
}

export function serviceHealth(service, scenarioId = null) {
  const scenario = getActiveScenario(scenarioId);
  if (!scenario) return "healthy";
  if (scenario.fault.primary === service) return "critical";
  if (scenario.fault.affected?.includes(service)) return "degraded";
  return "healthy";
}

export function metricsFor(service, scenarioId = null, window = "15m") {
  const scenario = getActiveScenario(scenarioId);
  const current = currentMetrics(service, scenarioId);
  const series = Array.from({ length: 12 }, (_, index) => {
    const baseline = baselineSnapshot(service, index);
    const blend = scenario?.fault.affected?.includes(service) && index >= 8 ? (index - 7) / 4 : 0;
    const sample = {
      ts: new Date(Date.now() - (11 - index) * 65000).toISOString(),
      latency_ms: Number((baseline.latency_ms + (current.latency_ms - baseline.latency_ms) * blend).toFixed(2)),
      error_rate: Number((baseline.error_rate + (current.error_rate - baseline.error_rate) * blend).toFixed(3)),
      cpu: Number((baseline.cpu + (current.cpu - baseline.cpu) * blend).toFixed(2)),
      memory: Number((baseline.memory + (current.memory - baseline.memory) * blend).toFixed(2)),
      queue_lag: Math.round(baseline.queue_lag + (current.queue_lag - baseline.queue_lag) * blend),
      qps: Math.round(baseline.qps + (current.qps - baseline.qps) * blend)
    };
    return sample;
  });

  let anomalyScore = 0;
  const base = NODE_BASE[service];
  if (base) {
    anomalyScore = Math.max(
      anomalyScore,
      Math.min(1, (current.latency_ms - base.latency_ms) / Math.max(base.latency_ms * 3, 100)),
      Math.min(1, (current.error_rate - base.error_rate) / 10),
      Math.min(1, (current.cpu - base.cpu) / 60),
      Math.min(1, (current.queue_lag - base.queue_lag) / 2000)
    );
  }

  return {
    service,
    window,
    generated_at: new Date().toISOString(),
    current,
    series,
    anomaly_score: Number(anomalyScore.toFixed(3)),
    signals: scenario?.signals?.[service] ?? []
  };
}

function relativeTime(owner, offsetSec) {
  return new Date(owner.now - offsetSec * 1000).toISOString();
}

export function logsFor(service, scenarioId = null, options = {}) {
  const scenario = getActiveScenario(scenarioId);
  const now = Date.now();
  let entries = [];
  if (scenario?.logs?.[service]) {
    entries = scenario.logs[service].map((entry) => ({
      ts: relativeTime({ now }, entry.tsOffsetSec),
      service,
      level: entry.level,
      message: entry.message
    }));
  } else {
    entries = [
      {
        ts: new Date(now - 180000).toISOString(),
        service,
        level: "INFO",
        message: `service=${service} heartbeat ok; no error-level anomalies in selected window`
      }
    ];
  }
  const query = String(options.query ?? "").toLowerCase();
  const level = String(options.level ?? "").toUpperCase();
  const limit = Math.max(1, Math.min(Number(options.limit) || 20, 50));
  return entries
    .filter((entry) => !level || entry.level.toUpperCase() === level)
    .filter((entry) => !query || entry.message.toLowerCase().includes(query))
    .slice(0, limit);
}

export function tracesFor(service, scenarioId = null, options = {}) {
  const scenario = getActiveScenario(scenarioId);
  const minDuration = Number(options.minDurationMs || 0);
  const limit = Math.max(1, Math.min(Number(options.limit) || 5, 10));
  let traces = scenario?.traces?.[service] ?? [];
  if (!traces.length) {
    traces = [
      {
        traceId: `tr-base-${service}`,
        rootService: service,
        operation: `GET /${service}/health`,
        durationMs: Math.round(currentMetrics(service, scenarioId).latency_ms + 20),
        error: false,
        spans: [{ service, operation: "request", selfMs: Math.round(currentMetrics(service, scenarioId).latency_ms) }]
      }
    ];
  }
  return traces.filter((trace) => trace.durationMs >= minDuration).slice(0, limit);
}

export function deploysFor(service, scenarioId = null) {
  const scenario = getActiveScenario(scenarioId);
  const now = Date.now();
  const deploys = scenario?.deploys?.[service] ?? [];
  return deploys.map((deploy) => ({
    service: deploy.service,
    version: deploy.version,
    status: deploy.status,
    operator: deploy.operator ?? "release-bot",
    commit: deploy.commit ?? null,
    note: deploy.note ?? null,
    deployedAt: new Date(now + deploy.deployedAtOffsetMin * 60000).toISOString(),
    minutesAgo: Math.abs(deploy.deployedAtOffsetMin)
  }));
}

export function configDiffFor(service, scenarioId = null) {
  const scenario = getActiveScenario(scenarioId);
  const diff = scenario?.configDiffs?.[service];
  if (!diff) {
    return {
      service,
      changes: [],
      note: "No relevant configuration changes found in the last 60 minutes."
    };
  }
  const now = Date.now();
  return {
    ...diff,
    changedAt: new Date(now + diff.changedAtOffsetMin * 60000).toISOString(),
    minutesAgo: Math.abs(diff.changedAtOffsetMin)
  };
}

export function inferScenarioFromAlert(alert) {
  const text = `${alert.alertname ?? ""} ${alert.service ?? ""} ${alert.message ?? ""} ${
    JSON.stringify(alert.labels ?? {})
  }`.toLowerCase();
  if (/synthetic|probe|nightly|warmup|maintenance/.test(text)) return "synthetic-noise";
  if (/bad.?canary|rollout|deploy|release/.test(text) || text.includes("payment5xx")) return "bad-canary";
  if (/kafka|consumer.?lag|poison|dlq|partition/.test(text)) return "kafka-poison";
  if (/retry|thread.?pool|exhausted|cascade/.test(text)) return "retry-storm";
  if (/cache|redis|hit.?ratio|stampede|hot.?key/.test(text)) return "cache-stampede";
  if (/slow|latency|p99|p95|timeout|sql|mysql/.test(text)) return "slow-query";
  return null;
}

export function scenarioExpected(scenarioId) {
  const scenario = getActiveScenario(scenarioId);
  if (!scenario) return null;
  return {
    title: scenario.fault.title,
    category: scenario.expected.category,
    root_cause: scenario.fault.rootCause,
    root_cause_terms: scenario.expected.rootCauseTerms,
    supporting_sources: scenario.expected.supportingSources,
    prioritized_action_terms: scenario.expected.prioritizedActionTerms
  };
}

export function scenarioTitle(scenarioId, fallback) {
  return getActiveScenario(scenarioId)?.fault?.title ?? fallback;
}

export function scenarioRootCause(scenarioId) {
  return getActiveScenario(scenarioId)?.fault?.rootCause ?? null;
}
