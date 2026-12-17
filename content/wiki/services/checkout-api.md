---
id: wiki-checkout-api
title: Checkout API Service Card
type: wiki
tags: checkout-api, checkout, slo, latency, orders
services: checkout-api
categories: latency, deployment, cache, errors
---

# Checkout API

- **Tier:** 1
- **Owner:** checkout
- **SLO:** p99 < 800ms, 5xx < 1%
- **Upstream:** edge-gateway
- **Downstream:** order-service, payment-service, cache-redis
- **High-risk dependencies:** mysql-orders through order-service; payment provider through payment-service

## Common failure patterns

- **Synchronous database amplification:** order history lookups without an index can dominate checkout latency.
- **Downstream payment errors:** a payment canary can surface as checkout 5xx.
- **Cache stampede:** a drop in hot-key hit ratio shifts load to primary storage.

## Verification

Checkout is healthy only when its own p99/error rate return to baseline **and** the slow dependency span disappears from traces.
