export class AnalysisQueue {
  constructor({ db, eventBus = null }) {
    this.db = db;
    this.eventBus = eventBus;
    this.jobs = [];
    this.active = 0;
    this.completed = 0;
    this.failed = 0;
    this.lastError = null;
    this.idleResolvers = [];
    this.closed = false;
  }

  stats() {
    const settings = this.db.getSettings();
    const concurrency = Math.max(1, Number(settings.deepConcurrency ?? 2));
    const maxQueue = Math.max(0, Number(settings.maxDeepQueue ?? 8));
    return {
      active: this.active,
      pending: this.jobs.length,
      concurrency,
      maxQueue,
      capacity: maxQueue,
      utilization: concurrency ? Math.round((this.active / concurrency) * 100) : 0,
      completed: this.completed,
      failed: this.failed,
      lastError: this.lastError
    };
  }

  emitState() {
    this.eventBus?.emit("queue.updated", this.stats());
  }

  enqueue(incidentId, task) {
    if (this.closed) return Promise.reject(new Error("Analysis queue is closed"));
    const promise = new Promise((resolve, reject) => {
      this.jobs.push({ incidentId, task, resolve, reject });
      this.emitState();
      this.drain();
    });
    promise.catch(() => {});
    return promise;
  }

  drain() {
    const concurrency = Math.max(1, Number(this.db.getSetting("deepConcurrency", 2)));
    while (this.active < concurrency && this.jobs.length) {
      const job = this.jobs.shift();
      this.active += 1;
      this.emitState();
      Promise.resolve()
        .then(() => job.task())
        .then(
          (value) => {
            this.completed += 1;
            job.resolve(value);
          },
          (error) => {
            this.failed += 1;
            this.lastError = { incidentId: job.incidentId, message: error.message, at: new Date().toISOString() };
            job.reject(error);
          }
        )
        .finally(() => {
          this.active -= 1;
          this.emitState();
          this.drain();
          this.resolveIdleIfNeeded();
        });
    }
  }

  resolveIdleIfNeeded() {
    if (this.active !== 0 || this.jobs.length !== 0) return;
    const resolvers = this.idleResolvers.splice(0);
    for (const resolve of resolvers) resolve();
  }

  waitForIdle() {
    if (this.active === 0 && this.jobs.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleResolvers.push(resolve));
  }

  async close() {
    this.closed = true;
    const pending = this.jobs.splice(0);
    for (const job of pending) job.reject(new Error("Analysis queue closed"));
    await this.waitForIdle();
  }
}
