---
id: queue-backlog-triage
title: Queue Backlog & Consumer Triage
category: queue
tags: kafka, consumer, lag, backlog, poison, dlq, partition, retry
services: kafka-orders, notification-worker
tools: observability.get_neighbors, observability.query_metrics, observability.get_traces, observability.search_logs, observability.recent_deploys, observability.get_config_diff
---

# Queue Backlog & Consumer Triage

1. Separate producer throughput problems from consumer stalls by comparing QPS and partition lag.
2. Check whether lag grows across all partitions or a single partition.
3. Search consumer logs for repeated offsets, deserialization errors, retry loops and DLQ state.
4. Confirm whether a poisonous message blocks progress behind a stable offset.
5. Prefer isolating the bad message to DLQ, then replay after a schema-compatible fix. Never silently skip events without an audit record.
6. Verify lag trend and downstream notification latency after remediation.
