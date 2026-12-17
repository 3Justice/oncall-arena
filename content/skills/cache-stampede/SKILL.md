---
id: cache-stampede-triage
title: Cache Miss & Stampede Triage
category: cache
tags: cache, redis, hit-ratio, hot-key, ttl, stampede, eviction
services: cache-redis, edge-gateway, checkout-api, mysql-orders
tools: observability.get_neighbors, observability.query_metrics, observability.get_traces, observability.search_logs, observability.recent_deploys, observability.get_config_diff
---

# Cache Miss & Stampede Triage

1. Compare cache hit ratio, eviction rate and request latency before and during the incident.
2. Inspect traces for a missing cache span followed by a database or expensive origin call.
3. Check whether misses are concentrated in hot keys, a batch TTL expiry, eviction pressure or key format changes.
4. Look for a QPS surge at the origin service to confirm cache penetration.
5. Recommend single-flight/coalescing, TTL jitter, hot-key prewarming and origin concurrency limits.
6. Verify hit ratio, origin QPS and edge latency recover together.
