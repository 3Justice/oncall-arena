#!/usr/bin/env node
import { createApp } from "./src/app.js";
import { createHttpServer } from "./src/http/http-server.js";

async function main() {
  const app = await createApp();
  await app.start();
  const server = createHttpServer(app);
  let closing = false;

  server.on("error", async (error) => {
    const hint =
      error.code === "EADDRINUSE"
        ? `端口 ${app.config.port} 已被占用，可通过 PORT 环境变量指定其它端口。`
        : error.code === "EPERM"
          ? `当前环境不允许监听 ${app.config.host}:${app.config.port}。`
          : error.message;
    console.error(`[oncallarena] 启动 HTTP 服务失败：${hint}`);
    await app.close().catch(() => {});
    process.exit(1);
  });

  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    console.log(`\n[oncallarena] ${signal} received, shutting down...`);
    const closed = new Promise((resolve) => server.close(resolve));
    await app.close();
    server.closeAllConnections?.();
    await closed;
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  server.listen(app.config.port, app.config.host, () => {
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : app.config.port;
    console.log("");
    console.log("  ONCALL ARENA  ·  Agent incident response arena");
    console.log(`  Workbench     http://${app.config.host}:${port}`);
    console.log(`  API health    http://${app.config.host}:${port}/api/health`);
    console.log(`  Storage       ${app.config.dbPath}`);
    const mcpStatus = app.mcp.status();
    const servers = mcpStatus.servers.map((item) => `${item.id}(${item.transport}, ${item.toolCount} tools)`).join(", ");
    console.log(`  MCP           ${servers || "none"}`);
    const provider = app.providers.status(app.db.getSettings());
    console.log(`  Provider      ${provider.activeProvider}${provider.fallbackReason ? ` (fallback: ${provider.fallbackReason})` : ""}`);
    if (app.config.autoSeed) console.log("  Demo          seeded with 4 incidents + recurring noise history");
    if (app.recoveredIncidents) console.log(`  Recovery      resumed ${app.recoveredIncidents} interrupted investigation(s)`);
    console.log("");
  });
}

main().catch((error) => {
  console.error("[oncallarena] failed to start:", error);
  process.exit(1);
});
