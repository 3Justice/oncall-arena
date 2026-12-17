---
id: wiki-mysql-orders
title: MySQL Orders Data Store
type: wiki
tags: mysql, orders, slow-query, index, sql, filesort
services: mysql-orders
categories: latency, cache, resource
---

# MySQL Orders

- **Tier:** 1 shared data store
- **Owner:** data-platform
- **SLO:** p99 < 120ms; no sustained slow-query burst
- **Callers:** order-service, payment-service

## Signals worth checking

- Query plan `ALL`, `key=NULL`, high `rows_examined` or `Using filesort`.
- CPU above 85% accompanied by slow-query count growth.
- Query QPS far above baseline after a cache incident.

## Safe remediation examples

- Online DDL for a missing composite index with a verified rollback plan.
- Rate-limit origin query bursts while a cache is being warmed.
- Use read replicas only when replication lag is inside the acceptable window.
