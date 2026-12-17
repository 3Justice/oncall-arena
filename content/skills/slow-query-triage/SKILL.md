---
id: slow-query-triage
title: Slow Query & Latency Triage
category: latency
tags: slow-query, sql, mysql, p99, timeout, cache, latency
services: checkout-api, mysql-orders, edge-gateway
tools: observability.get_neighbors, observability.query_metrics, observability.get_traces, observability.search_logs, observability.recent_deploys, observability.get_config_diff
---

# Slow Query & Latency Triage

1. Start from the alerting service and compare p99, error rate and QPS against its baseline.
2. Expand upstream callers and downstream dependencies. Separate the symptom service from the slow dependency.
3. Fetch traces above the SLO and identify the span with the largest self time.
4. Check database or cache evidence: query plan, rows examined, filesort, slow-log and connection pressure.
5. Check recent deployments and config diffs before blaming code. Absence of a release is itself evidence.
6. Prefer read-only diagnosis first. Recommend index, rollback, cache protection or timeout isolation according to the verified bottleneck.

Do not conclude "database is slow" without a trace, metric or log that connects the alerting service to the suspected dependency.
