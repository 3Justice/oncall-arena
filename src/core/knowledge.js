import fs from "node:fs";
import path from "node:path";
import { normalizeText, truncate } from "./utils.js";

function parseScalar(value) {
  const trimmed = value.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed
      .slice(1, -1)
      .split(",")
      .map((item) => item.trim().replace(/^['"]|['"]$/g, ""))
      .filter(Boolean);
  }
  return trimmed.replace(/^['"]|['"]$/g, "");
}

function parseMarkdownFile(filePath, kind) {
  const raw = fs.readFileSync(filePath, "utf8");
  const match = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  const meta = {};
  let body = raw;
  if (match) {
    body = match[2].trim();
    for (const line of match[1].split("\n")) {
      const separator = line.indexOf(":");
      if (separator === -1) continue;
      const key = line.slice(0, separator).trim();
      const value = parseScalar(line.slice(separator + 1));
      meta[key] = value;
    }
  }
  const id = meta.id ?? path.basename(path.dirname(filePath));
  const title = meta.title ?? body.match(/^#\s+(.+)$/m)?.[1] ?? id;
  const asList = (value) =>
    Array.isArray(value)
      ? value
      : String(value ?? "")
          .split(",")
          .map((item) => item.trim())
          .filter(Boolean);

  return {
    id,
    kind,
    title,
    description: truncate(body.replace(/^#.*$/gm, "").replace(/\s+/g, " ").trim(), 180),
    body,
    tags: asList(meta.tags),
    services: asList(meta.services),
    categories: [...asList(meta.categories), ...asList(meta.category)],
    tools: asList(meta.tools),
    path: path.relative(path.resolve(filePath, "..", "..", ".."), filePath)
  };
}

function walkMarkdown(directory) {
  if (!fs.existsSync(directory)) return [];
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walkMarkdown(fullPath));
    else if (entry.isFile() && entry.name.endsWith(".md")) files.push(fullPath);
  }
  return files.sort();
}

function tokenize(value) {
  return new Set(
    normalizeText(value)
      .split(/[^a-z0-9\u4e00-\u9fff_-]+/i)
      .filter((token) => token.length > 2)
  );
}

export class KnowledgeStore {
  constructor(contentDir) {
    this.contentDir = contentDir;
    this.skills = [];
    this.wiki = [];
    this.reload();
  }

  reload() {
    const skillsDir = path.join(this.contentDir, "skills");
    const wikiDir = path.join(this.contentDir, "wiki");
    this.skills = walkMarkdown(skillsDir).map((file) => parseMarkdownFile(file, "skill"));
    this.wiki = walkMarkdown(wikiDir).map((file) => parseMarkdownFile(file, "wiki"));
    return this.status();
  }

  status() {
    return {
      skills: this.skills.length,
      wiki: this.wiki.length,
      updatedAt: new Date().toISOString()
    };
  }

  all() {
    return {
      skills: this.skills.map(({ body, ...doc }) => doc),
      wiki: this.wiki.map(({ body, ...doc }) => doc)
    };
  }

  get(id) {
    return [...this.skills, ...this.wiki].find((doc) => doc.id === id) ?? null;
  }

  search(query, options = {}) {
    const kind = options.kind;
    const docs = [...this.skills, ...this.wiki].filter((doc) => !kind || doc.kind === kind);
    const terms = tokenize(query);
    if (!terms.size) return docs;
    return docs
      .map((doc) => {
        const haystack = normalizeText(`${doc.title} ${doc.tags.join(" ")} ${doc.body}`);
        let score = 0;
        for (const term of terms) {
          if (doc.title.toLowerCase().includes(term)) score += 5;
          if (doc.tags.some((tag) => tag.toLowerCase().includes(term))) score += 3;
          if (doc.services.some((service) => service.toLowerCase() === term)) score += 4;
          if (haystack.includes(term)) score += 1;
        }
        return { doc, score };
      })
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((entry) => entry.doc);
  }

  retrieve({ alert, category, neighbors = [] }) {
    const serviceTokens = [alert.service, ...neighbors].filter(Boolean).map(normalizeText);
    const queryText = [
      alert.service,
      alert.alertname,
      alert.message,
      JSON.stringify(alert.labels ?? {}),
      category,
      ...neighbors
    ].join(" ");
    const terms = tokenize(queryText);

    const scoreDoc = (doc) => {
      let score = 0;
      const tags = doc.tags.map(normalizeText);
      const services = doc.services.map(normalizeText);
      const categories = doc.categories.map(normalizeText);
      const body = normalizeText(`${doc.title} ${doc.body}`);
      const alertService = normalizeText(alert.service);

      if (services.includes(alertService)) score += 9;
      if (categories.includes(normalizeText(category))) score += 6;
      for (const neighbor of serviceTokens) {
        if (neighbor !== alertService && services.includes(neighbor)) score += 3;
      }
      for (const term of terms) {
        if (tags.some((tag) => tag.includes(term) || term.includes(tag))) score += 2.5;
        if (categories.some((item) => item.includes(term))) score += 2;
        if (body.includes(term)) score += 0.8;
      }
      if (doc.kind === "skill" && categories.includes(normalizeText(category))) score += 2;
      return score;
    };

    const select = (docs, limit) =>
      docs
        .map((doc) => ({ doc, score: scoreDoc(doc) }))
        .filter((entry) => entry.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map(({ doc, score }) => ({
          ...doc,
          relevance: Number(score.toFixed(2)),
          snippet: truncate(doc.body.replace(/\s+/g, " "), 460)
        }));

    return {
      skills: select(this.skills, 3),
      wiki: select(this.wiki, 4)
    };
  }
}
