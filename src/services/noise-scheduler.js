export class NoiseScheduler {
  constructor({ db, noise, eventBus, intervalHours = 24 }) {
    this.db = db;
    this.noise = noise;
    this.eventBus = eventBus;
    this.intervalHours = Math.max(1, Number(intervalHours) || 24);
    this.timer = null;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      try {
        this.scanNow();
      } catch (error) {
        this.eventBus?.emit("noise.error", { message: error.message });
      }
    }, this.intervalHours * 3600000);
    this.timer.unref?.();
  }

  scanNow() {
    const findings = this.noise.scan();
    this.eventBus?.emit("noise.updated", {
      count: findings.length,
      scannedAt: this.db.getSetting("noiseLastScanAt", null)
    });
    return findings;
  }

  close() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
