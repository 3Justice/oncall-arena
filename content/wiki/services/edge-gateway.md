---
id: wiki-edge-gateway
title: Edge Gateway Service Card
type: wiki
tags: edge-gateway, gateway, p99, cache, route, slo
services: edge-gateway
categories: latency, cache, deployment
---

# Edge Gateway

- **Tier:** 1
- **Owner:** platform
- **SLO:** p99 < 250ms; 5xx < 1%
- **Downstream:** checkout-api and other product APIs

## Triage notes

- Gateway latency is often a symptom of a downstream route. Inspect the route-level p99 and upstream span before changing gateway limits.
- A cache hit-ratio collapse on checkout routes usually points to cache-redis or a TTL policy change.
- Synthetic-probe alerts from staging are excluded from production incident escalation.
