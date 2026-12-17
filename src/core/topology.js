import fs from "node:fs";
import path from "node:path";

export class TopologyGraph {
  constructor(configPath) {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
    this.nodes = raw.nodes;
    this.edges = raw.edges;
    this.byId = new Map(this.nodes.map((node) => [node.id, node]));
  }

  getNode(id) {
    return this.byId.get(id) ?? null;
  }

  list() {
    return {
      nodes: this.nodes,
      edges: this.edges
    };
  }

  neighbors(service, depth = 2) {
    const maxDepth = Math.max(1, Math.min(Number(depth) || 1, 3));
    const start = this.getNode(service);
    if (!start) {
      return {
        focus: service,
        upstream: [],
        downstream: [],
        nodes: [],
        edges: []
      };
    }

    const upstream = new Set();
    const downstream = new Set();
    const relatedEdges = new Set();
    const nodeIds = new Set([service]);
    let frontier = [service];

    for (let level = 0; level < maxDepth; level += 1) {
      const next = [];
      for (const id of frontier) {
        for (const edge of this.edges) {
          if (edge.target === id) {
            upstream.add(edge.source);
            nodeIds.add(edge.source);
            relatedEdges.add(edge);
            if (!upstream.has(edge.source) || level === 0) next.push(edge.source);
          }
          if (edge.source === id) {
            downstream.add(edge.target);
            nodeIds.add(edge.target);
            relatedEdges.add(edge);
            if (!downstream.has(edge.target) || level === 0) next.push(edge.target);
          }
        }
      }
      frontier = [...new Set(next)];
    }

    return {
      focus: service,
      upstream: [...upstream].filter((id) => id !== service),
      downstream: [...downstream].filter((id) => id !== service),
      nodes: [...nodeIds].map((id) => this.getNode(id)).filter(Boolean),
      edges: [...relatedEdges]
    };
  }

  shortestPath(from, to) {
    if (from === to) return [from];
    const queue = [[from]];
    const seen = new Set([from]);
    while (queue.length) {
      const path = queue.shift();
      const current = path.at(-1);
      for (const edge of this.edges) {
        if (edge.source !== current || seen.has(edge.target)) continue;
        const nextPath = [...path, edge.target];
        if (edge.target === to) return nextPath;
        seen.add(edge.target);
        queue.push(nextPath);
      }
    }
    return [];
  }

  serviceLabel(service) {
    return this.getNode(service)?.name ?? service;
  }
}

export function loadTopology(configDir) {
  return new TopologyGraph(path.join(configDir, "topology.json"));
}
