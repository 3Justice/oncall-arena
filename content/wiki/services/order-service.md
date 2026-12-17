---
id: wiki-order-service
title: Order Service Service Card
type: wiki
tags: order-service, thread-pool, retry, inventory, cascade
services: order-service
categories: resource, queue, latency
---

# Order Service

- **Tier:** 1
- **Owner:** orders
- **SLO:** p99 < 600ms, thread-pool saturation < 80%
- **Upstream:** checkout-api
- **Downstream:** inventory-service, mysql-orders, kafka-orders

## Retry safety

Every retry path must have:

- a per-request retry budget;
- exponential backoff and jitter;
- a circuit breaker on the dependency;
- a bounded queue and observable rejection policy.

A timeout from inventory-service can amplify through order-service retries. Check retry configuration and thread-pool metrics together.
