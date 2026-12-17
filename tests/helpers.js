import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/app.js";

export async function createTestApp(overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oncall-arena-test-"));
  const app = await createApp({
    dbPath: path.join(dir, "arena.db"),
    runtimeDir: path.join(dir, "runtime"),
    autoSeed: false,
    disableMcp: true,
    disableMonitor: true,
    noiseIntervalHours: 24,
    ...overrides
  });
  await app.start();

  let closed = false;
  return {
    app,
    dir,
    async cleanup() {
      if (!closed) {
        closed = true;
        await app.close();
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}
