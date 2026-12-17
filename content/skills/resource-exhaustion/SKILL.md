---
id: resource-exhaustion-triage
title: Resource Exhaustion & Retry Storm Triage
category: resource
tags: oom, thread-pool, connection-pool, retry, cascade, timeout, gc
services: order-service, inventory-service, checkout-api
tools: observability.get_neighbors, observability.query_metrics, observability.get_traces, observability.search_logs, observability.recent_deploys, observability.get_config_diff
---

# Resource Exhaustion & Retry Storm Triage

1. Identify whether CPU, memory, thread pool, connection pool or queue depth is saturated.
2. Follow upstream and downstream dependencies to distinguish local leaks from cascading retries.
3. Inspect traces for repeated spans, amplified fan-out and inflated call counts.
4. Search for missing retry budgets, missing circuit breakers, tight timeouts or unbounded backoff.
5. Check recent config changes before assuming a code-level memory leak.
6. Stabilize by reducing retry pressure and protecting the failing resource, then validate latency and saturation recovery.
