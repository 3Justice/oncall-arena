export class EventBus {
  constructor() {
    this.clients = new Set();
    this.history = [];
  }

  subscribe(req, res) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ at: new Date().toISOString() })}\n\n`);
    this.clients.add(res);
    const heartbeat = setInterval(() => {
      if (!res.writableEnded) res.write(`: heartbeat ${Date.now()}\n\n`);
    }, 20000);
    const cleanup = () => {
      clearInterval(heartbeat);
      this.clients.delete(res);
    };
    req.on("close", cleanup);
    res.on("close", cleanup);
  }

  emit(type, payload) {
    const event = { type, payload, at: new Date().toISOString() };
    this.history.push(event);
    this.history = this.history.slice(-100);
    const frame = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of this.clients) {
      if (!res.writableEnded) res.write(frame);
    }
  }

  recent(limit = 20) {
    return this.history.slice(-limit);
  }

  close() {
    for (const res of this.clients) res.end();
    this.clients.clear();
  }
}
