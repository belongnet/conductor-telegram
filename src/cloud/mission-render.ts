import { escHtml } from "../bot/format.js";
import type { Card, Keyboard } from "./rich.js";

/**
 * Cards are written once and come out twice: rich Markdown for clients that draw rich messages, and HTML text for the
 * rest. Each is built directly rather than converted, so the fallback never shows stray Markdown.
 */
export type Seg = string | { b: string } | { c: string } | { i: string } | { a: string; href: string } | { m: string };

/** GFM backslash escapes for every ASCII punctuation mark that can start formatting, and entities for HTML. */
export function mdEsc(text: string): string {
  return String(text ?? "").replace(/[\\`*_{}[\]()#+\-.!|<>~=$^&:]/g, (c) => `\\${c}`).replace(/\r?\n/g, " ");
}

function mdSeg(seg: Seg): string {
  if (typeof seg === "string") return mdEsc(seg);
  if ("b" in seg) return `**${mdEsc(seg.b)}**`;
  if ("c" in seg) return `\`${String(seg.c).replace(/`/g, "'")}\``;
  if ("i" in seg) return `*${mdEsc(seg.i)}*`;
  if ("m" in seg) return `*${mdEsc(seg.m)}*`;
  return `[${mdEsc(seg.a)}](${seg.href.replace(/[()\s]/g, encodeURIComponent)})`;
}

function htmlSeg(seg: Seg): string {
  if (typeof seg === "string") return escHtml(seg);
  if ("b" in seg) return `<b>${escHtml(seg.b)}</b>`;
  if ("c" in seg) return `<code>${escHtml(seg.c)}</code>`;
  if ("i" in seg) return `<i>${escHtml(seg.i)}</i>`;
  if ("m" in seg) return `<i>${escHtml(seg.m)}</i>`;
  return `<a href="${escHtml(seg.href)}">${escHtml(seg.a)}</a>`;
}

export class Doc {
  private md: string[] = [];
  private html: string[] = [];
  private inList = false;

  private block(md: string, html: string, list = false): this {
    if (this.md.length && !(list && this.inList)) this.md.push("");
    this.md.push(md);
    this.html.push(html);
    this.inList = list;
    return this;
  }

  /** The card's title line. */
  title(text: string, meta?: string): this {
    return this.block(`## ${mdEsc(text)}${meta ? ` · ${mdEsc(meta)}` : ""}`, `<b>${escHtml(text)}</b>${meta ? ` · ${escHtml(meta)}` : ""}`);
  }

  /** A section heading, in small caps on rich clients. */
  h(text: string): this {
    if (this.html.length) this.html.push("");
    return this.block(`#### ${mdEsc(text)}`, `<b>${escHtml(text.toUpperCase())}</b>`);
  }

  p(...segs: Seg[]): this {
    return this.block(segs.map(mdSeg).join(""), segs.map(htmlSeg).join(""));
  }

  li(...segs: Seg[]): this {
    return this.block(`- ${segs.map(mdSeg).join("")}`, `• ${segs.map(htmlSeg).join("")}`, true);
  }

  task(done: boolean, ...segs: Seg[]): this {
    return this.block(`- [${done ? "x" : " "}] ${segs.map(mdSeg).join("")}`, `${done ? "☑" : "☐"} ${segs.map(htmlSeg).join("")}`, true);
  }

  quote(text: string): this {
    const all = String(text).split(/\r?\n/);
    // A long question often states the ask on its last line. Keep that line when the context is trimmed.
    const lines = all.length <= 12 ? all : [...all.slice(0, 10), "…", all[all.length - 1]];
    return this.block(lines.map((line) => `> ${mdEsc(line)}`).join("\n"), `<blockquote>${escHtml(lines.join("\n"))}</blockquote>`);
  }

  /** Collapsed detail: a `<details>` block on rich clients, an expandable quote elsewhere. */
  details(summary: string, lines: string[]): this {
    if (!lines.length) return this;
    return this.block(`<details><summary>${escHtml(summary)}</summary>\n\n${lines.map((line) => `- ${mdEsc(line)}`).join("\n")}\n\n</details>`,
      `<b>${escHtml(summary)}</b>\n<blockquote expandable>${escHtml(lines.join("\n"))}</blockquote>`);
  }

  /** A native table on rich clients; one line per row elsewhere. */
  table(headers: string[], rows: string[][]): this {
    if (!rows.length) return this;
    const md = [`| ${headers.map(mdEsc).join(" | ")} |`, `|${headers.map(() => "---").join("|")}|`,
      ...rows.map((row) => `| ${row.map((cell) => mdEsc(cell)).join(" | ")} |`)].join("\n");
    const html = rows.map((row) => `• <b>${escHtml(row[0] ?? "")}</b>${row.slice(1).filter(Boolean).map((cell) => ` · ${escHtml(cell)}`).join("")}`).join("\n");
    return this.block(md, html);
  }

  code(text: string): this {
    const body = String(text).replace(/```/g, "'''");
    return this.block(`\`\`\`\n${body}\n\`\`\``, `<pre>${escHtml(body)}</pre>`);
  }

  card(keyboard?: Keyboard): Card {
    return { markdown: this.md.join("\n"), html: this.html.join("\n").replace(/\n{3,}/g, "\n\n"), ...(keyboard?.length ? { keyboard } : {}) };
  }
}

/** `12m`, `3h`, `2d`: how long ago, or how long something has run. */
export function age(from: number | undefined, now = Date.now()): string {
  if (!from) return "";
  const seconds = Math.max(0, Math.floor((now - from) / 1000));
  if (seconds < 60) return "now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

export function clipText(text: string | undefined | null, max: number): string {
  const value = String(text ?? "").replace(/\s+/g, " ").trim();
  return value.length > max ? `${value.slice(0, max - 1).trimEnd()}…` : value;
}

/** Status words, in the compact vocabulary cards use. */
export function statusWord(status: string, sleeping = false): string {
  if (sleeping && status !== "running") return "sleeping";
  return ({ starting: "starting", running: "running", done: "idle", failed: "failed", stopped: "stopped", archived: "archived" } as Record<string, string>)[status] ?? status;
}
