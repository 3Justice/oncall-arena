import test from "node:test";
import assert from "node:assert/strict";
import { createTestApp } from "./helpers.js";

test("connects to the stdio MCP server and reads scenario state across processes", async () => {
  const { app, cleanup } = await createTestApp({ disableMcp: false });
  try {
    const status = app.mcp.status();
    assert.equal(status.totalTools, 7);
    assert.equal(status.servers[0].transport, "stdio");
    assert.equal(status.servers[0].connected, true);

    app.demoState.set("slow-query");
    const metrics = await app.mcp.callTool("observability.query_metrics", {
      service: "checkout-api",
      window: "15m"
    });
    assert.equal(metrics.isError, false);
    assert.equal(metrics.data.current.latency_ms, 2450);

    const graph = await app.mcp.callTool("observability.get_neighbors", {
      service: "checkout-api",
      depth: 3
    });
    const nodes = new Map(graph.data.nodes.map((node) => [node.id, node]));
    assert.equal(graph.data.focus_health, "degraded");
    assert.ok(nodes.has("mysql-orders"));
    assert.equal(nodes.get("mysql-orders").observed_health, "critical");
    assert.ok(graph.data.edges.length > 0);
  } finally {
    await cleanup();
  }
});
