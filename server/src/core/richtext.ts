import { HttpError } from "./types.js";

/**
 * Rich text is stored as a ProseMirror/Tiptap JSON document: { type: "doc", content: [nodes] }.
 * Nodes: paragraph, heading (attrs.level), bulletList, orderedList, listItem, blockquote, codeBlock,
 * horizontalRule, hardBreak, image (attrs.src, attrs.alt), text (with marks: bold, italic, strike,
 * code, underline, link {href}).
 */
export interface RichNode {
  type: string;
  attrs?: Record<string, any>;
  content?: RichNode[];
  text?: string;
  marks?: { type: string; attrs?: Record<string, any> }[];
}

const ALLOWED = new Set(["doc", "paragraph", "heading", "bulletList", "orderedList", "listItem", "blockquote", "codeBlock", "horizontalRule", "hardBreak", "image", "text"]);
const MAX_DEPTH = 20;

/** Accepts a document object, its JSON string, or plain text (one paragraph per line). */
export function toRichText(value: unknown, path: string): RichNode {
  let doc: unknown = value;
  if (typeof value === "string") {
    const s = value.trim();
    if (s.startsWith("{")) {
      try {
        doc = JSON.parse(s);
      } catch {
        throw new HttpError(400, `Field "${path}" must be a rich text document`);
      }
    } else {
      doc = { type: "doc", content: s.split(/\r?\n/).map((line) => (line ? { type: "paragraph", content: [{ type: "text", text: line }] } : { type: "paragraph" })) };
    }
  }
  check(doc, path, 0);
  if ((doc as RichNode).type !== "doc") throw new HttpError(400, `Field "${path}" must be a rich text document ({ type: "doc" })`);
  return doc as RichNode;
}

function check(node: unknown, path: string, depth: number) {
  if (depth > MAX_DEPTH) throw new HttpError(400, `Field "${path}": rich text nested too deep`);
  if (!node || typeof node !== "object" || Array.isArray(node)) throw new HttpError(400, `Field "${path}": invalid rich text node`);
  const n = node as RichNode;
  if (!ALLOWED.has(n.type)) throw new HttpError(400, `Field "${path}": unsupported rich text node "${n.type}"`);
  if (n.type === "text" && typeof n.text !== "string") throw new HttpError(400, `Field "${path}": text node without text`);
  if (n.type === "image" && !/^(https?:\/\/|\/media\/)/.test(String(n.attrs?.src ?? ""))) throw new HttpError(400, `Field "${path}": image needs an http(s) or /media/ src`);
  for (const m of n.marks ?? []) if (m.type === "link" && !/^(https?:|mailto:|\/(?![\/\\])|#)/.test(String(m.attrs?.href ?? ""))) throw new HttpError(400, `Field "${path}": unsafe link`);
  if (n.content !== undefined) {
    if (!Array.isArray(n.content)) throw new HttpError(400, `Field "${path}": content must be an array`);
    for (const c of n.content) check(c, path, depth + 1);
  }
}

/** Plain text of a document: search index, length checks. */
export function richTextPlain(node: unknown): string {
  if (!node || typeof node !== "object") return typeof node === "string" ? node : "";
  const n = node as RichNode;
  if (n.type === "text") return n.text ?? "";
  if (n.type === "hardBreak") return "\n";
  const inner = (n.content ?? []).map(richTextPlain).join(n.type === "doc" || n.type.endsWith("List") ? "\n" : "");
  return ["paragraph", "heading", "blockquote", "codeBlock", "listItem"].includes(n.type) ? `${inner}\n` : inner;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Safe HTML for a document (every text escaped, only the node types above). */
export function richTextToHtml(node: unknown): string {
  if (!node || typeof node !== "object") return "";
  const n = node as RichNode;
  const inner = () => (n.content ?? []).map(richTextToHtml).join("");
  switch (n.type) {
    case "doc":
      return inner();
    case "text": {
      let out = esc(n.text ?? "");
      for (const m of n.marks ?? []) {
        if (m.type === "bold") out = `<strong>${out}</strong>`;
        else if (m.type === "italic") out = `<em>${out}</em>`;
        else if (m.type === "strike") out = `<s>${out}</s>`;
        else if (m.type === "underline") out = `<u>${out}</u>`;
        else if (m.type === "code") out = `<code>${out}</code>`;
        else if (m.type === "link") out = `<a href="${esc(String(m.attrs?.href ?? ""))}" rel="noopener noreferrer">${out}</a>`;
      }
      return out;
    }
    case "paragraph":
      return `<p>${inner()}</p>`;
    case "heading": {
      const level = Math.min(Math.max(Number(n.attrs?.level) || 2, 1), 6);
      return `<h${level}>${inner()}</h${level}>`;
    }
    case "bulletList":
      return `<ul>${inner()}</ul>`;
    case "orderedList":
      return `<ol>${inner()}</ol>`;
    case "listItem":
      return `<li>${inner()}</li>`;
    case "blockquote":
      return `<blockquote>${inner()}</blockquote>`;
    case "codeBlock":
      return `<pre><code>${inner()}</code></pre>`;
    case "horizontalRule":
      return "<hr>";
    case "hardBreak":
      return "<br>";
    case "image":
      return `<img src="${esc(String(n.attrs?.src ?? ""))}" alt="${esc(String(n.attrs?.alt ?? ""))}">`;
    default:
      return inner();
  }
}
