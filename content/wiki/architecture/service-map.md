---
id: wiki-service-map
title: Service Map & Dependency Direction
type: wiki
tags: topology, upstream, downstream, service-map, architecture
services: edge-gateway, checkout-api, order-service, inventory-service, payment-service, cache-redis, mysql-orders, kafka-orders, notification-worker
categories: latency, resource, queue, deployment, cache
---

# Service Map

Edge direction means **caller → dependency**:

```text
edge-gateway → checkout-api → order-service → inventory-service
                        │          ├──────→ mysql-orders
                        │          └──────→ kafka-orders → notification-worker
                        ├──────→ payment-service ──────→ mysql-orders
                        └──────→ cache-redis
inventory-service ──────────────→ cache-redis
```

When triaging a service:

- **Upstream** services explain who is affected and how impact propagates to users.
- **Downstream** services are candidate causes, especially when the alerting service's own CPU, memory and deploy state are normal.
- Expand two hops only for discovery. Investigate the most anomalous path first to keep traces bounded.
