/** What the PDF reports share: language, numbers, Stingray's look, charts and tables, and the printing. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const LANG = process.argv[2] ?? "it";
if (!["it", "en"].includes(LANG)) throw new Error("The language is it or en");
export const L = (it, en) => (LANG === "it" ? it : en);
export const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROOT = join(HERE, "..");
export const read = (name) => JSON.parse(readFileSync(join(HERE, "results", `${name}.json`), "utf8"));

// The logo and its colors come from the panel, so the report follows them.
const logoSource = readFileSync(join(ROOT, "web/src/components/Logo.tsx"), "utf8");
const LOGO = /LOGO_PATH = "([^"]+)"/.exec(logoSource)[1];
const [FROM, TO] = [/from: "(#\w+)"/, /to: "(#\w+)"/].map((r) => r.exec(logoSource)[1]);
const font = (path) => pathToFileURL(join(ROOT, "node_modules", path)).href;

export const IDS = ["stingray", "directus", "payload", "strapi"];
export const TESTS = {
  byId: [L("Un record per id", "One record by id"), L("La lettura più semplice", "The simplest read")],
  bySlug: [L("Un record per slug", "One record by slug"), L("La pagina di un articolo", "The page of an article")],
  newest: [L("Ultimi 25", "Latest 25"), L("La home di un blog", "The home page of a blog")],
  category: [L("Ultimi 25 di una categoria", "Latest 25 of a category"), L("Filtro e ordinamento insieme", "Filter and sort together")],
  withRelations: [L("25 con autore e tag", "25 with author and tags"), L("Una lista con le sue relazioni", "A list with its relations")],
  byTag: [L("Ultimi 25 con un tag", "Latest 25 with a tag"), L("Filtro attraverso una relazione", "Filter through a relation")],
  authorsWithPosts: [L("10 autori con 5 post", "10 authors, 5 posts each"), L("Pochi elementi per ciascuno", "A few items for each")],
  contains: [L("Testo nel titolo", "Text in the title"), L("Una parte qualsiasi del titolo", "Any part of the title")],
  create: [L("Creazione", "Create"), L("Un nuovo post", "A new post")],
  update: [L("Modifica", "Update"), L("Un campo di un post", "One field of a post")],
};
export const n = (x, digits = 0) => x.toLocaleString(L("it-IT", "en-GB"), { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: "always" });
export const ms = (x) => n(x, x < 10 ? 2 : 0);
export const rate = (x) => n(x, x < 1 ? 2 : x < 10 ? 1 : 0);
export const sizeName = (x) => (x < 1e6 ? n(x) : L(`${x / 1e6} ${x === 1e6 ? "milione" : "milioni"}`, `${x / 1e6} million`));
export const median = (list) => { const s = [...list].sort((a, b) => a - b); return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
export const value = (r, id, test, key) => r.systems[id].scenarios[test]?.[key] ?? null;
export const failed = (r, id, test) => !!r.systems[id].scenarios[test]?.failed;

export const mark = (size, id) => `<svg viewBox="0 0 32 32" width="${size}" height="${size}"><defs><linearGradient id="${id}" x1="0" x2="1" y1="0" y2="1"><stop offset="0" stop-color="${FROM}"/><stop offset="1" stop-color="${TO}"/></linearGradient></defs><path d="${LOGO}" fill="url(#${id})"/></svg>`;
const NONE = { failed: L("nessuna risposta", "no answer"), impossible: L("non possibile", "not possible") };
/** Bars that share a baseline; each panel has its own scale unless `max` says otherwise. */
export const bars = (rows, format, max = Math.max(...rows.map((r) => r.value ?? 0))) => {
  return `<div class="bars">${rows.map((r) => `<div class="row ${r.cls ?? ""}"><span class="name">${r.name}</span><span class="track">${r.value === null ? `<em>${r.failed ? NONE.failed : NONE.impossible}</em>` : `<i style="width:${Math.max((r.value / max) * 80, 0.6)}%"></i><b>${format(r.value)}</b>`}</span></div>`).join("")}</div>`;
};
/** Requests per second as the records grow: both scales are logarithmic, a flat line means no slowdown. */
const LINES = { stingray: ["#8b8cf8", (x, y) => `<circle cx="${x}" cy="${y}" r="4"/>`], directus: ["#c98500", (x, y) => `<rect x="${x - 3.6}" y="${y - 3.6}" width="7.2" height="7.2"/>`], payload: ["#e35fa3", (x, y) => `<path d="M${x} ${y - 4.6}l4.4 7.8h-8.8z"/>`], strapi: ["#199e70", (x, y) => `<path d="M${x} ${y - 5}l5 5l-5 5l-5-5z"/>`] };
export const growth = (results, test) => {
  const [low, high] = [0.05, 6000], X = (i) => 48 + (i * 231) / (results.length - 1), Y = (v) => 12 + (1 - Math.log(v / low) / Math.log(high / low)) * 130;
  const ticks = [0.1, 1, 10, 100, 1000].map((v) => `<line x1="34" x2="300" y1="${Y(v)}" y2="${Y(v)}" stroke="#ffffff14"/><text x="28" y="${Y(v) + 3.5}" text-anchor="end">${n(v, v < 1 ? 1 : 0)}</text>`).join("");
  const lines = [...IDS].reverse().map((id) => {
    const [color, shape] = LINES[id], points = results.map((r, i) => [X(i), value(r, id, test, "rps"), failed(r, id, test)]);
    const good = points.filter((q) => q[1] !== null);
    if (!good.length) return "";
    const lost = points.filter((q) => q[2]).map(([x]) => { const px = x + (IDS.indexOf(id) - 2) * 13; return `<path d="M${px - 3.6} 147.4l7.2 7.2m0-7.2l-7.2 7.2" stroke="${color}" stroke-width="2.2"/>`; }).join("");
    return `<polyline points="${good.map(([x, v]) => `${x},${Y(v)}`).join(" ")}" fill="none" stroke="${color}" stroke-width="2"/><g fill="${color}" stroke="#141416" stroke-width="1.5">${good.map(([x, v]) => shape(x, Y(v))).join("")}</g>${lost}`;
  }).join("");
  return `<svg class="lines" viewBox="0 0 306 174">${ticks}${results.map((r, i) => `<text x="${X(i)}" y="170" text-anchor="middle">${sizeName(r.posts)}</text>`).join("")}${lines}</svg>`;
};
export const key = (r) => `<div class="legend">${IDS.map((id) => `<span><svg viewBox="0 0 12 12" width="3.4mm" height="3.4mm" fill="${LINES[id][0]}">${LINES[id][1](6, 6)}</svg>${r.systems[id].name}</span>`).join("")}${Object.values(r.systems).some((s) => Object.values(s.scenarios).some((x) => x.failed)) ? `<span><svg viewBox="0 0 12 12" width="3.4mm" height="3.4mm"><path d="M2 2l8 8m0-8l-8 8" stroke="#d4d4d8" stroke-width="2"/></svg>${L("Nessuna risposta in 60 secondi", "No answer in 60 seconds")}</span>` : ""}</div>`;
export const systems = (r, get, lost = () => false) => IDS.map((id) => ({ name: r.systems[id].name, value: get(id), failed: lost(id), cls: id === "stingray" ? "us" : "" }));
export const panel = (title, sub, body, cls = "") => `<div class="panel ${cls}"><h3>${title}</h3><p class="sub">${sub}</p>${body}</div>`;
export const grid = (r, key, format) => `<div class="grid">${Object.entries(TESTS).map(([t, [title, sub]]) => panel(title, sub, bars(systems(r, (id) => value(r, id, t, key), (id) => failed(r, id, t)), format))).join("")}</div>`;

let pageNumber = 0;
export const pages = (name) => (kicker, title, intro, body) => `<section><header>${mark(20, `m${++pageNumber}`)}<span>Stingray</span><span class="kicker">${kicker}</span></header><h2>${title}</h2><p class="intro">${intro}</p>${body}<footer><span>${name}</span><span>${pageNumber + 1}</span></footer></section>`;
export const table = (title, r, key, format, lowIsBest) => `<h3 class="cap">${title}</h3><table><thead><tr><th></th>${IDS.map((id) => `<th>${r.systems[id].name}</th>`).join("")}</tr></thead><tbody>${Object.entries(TESTS).map(([t, [name]]) => {
  const list = IDS.map((id) => value(r, id, t, key)), best = (lowIsBest ? Math.min : Math.max)(...list.filter((x) => x !== null));
  return `<tr><td>${name}</td>${list.map((x, i) => `<td class="${x === best && x !== null ? "best" : ""}">${x !== null ? format(x) : failed(r, IDS[i], t) ? "✕" : r.systems[IDS[i]].scenarios[t]?.alone ? "·" : "–"}</td>`).join("")}</tr>`;
}).join("")}</tbody></table>`;
export const percent = (x) => `${n(x)}%`;
export const list = (items) => `<ul>${items.map(([b, t]) => `<li><b>${b}</b><span>${t}</span></li>`).join("")}</ul>`;

export const css = `
@font-face { font-family: Inter; src: url("${font("@fontsource-variable/inter/files/inter-latin-wght-normal.woff2")}"); font-weight: 100 900; }
@font-face { font-family: Mono; src: url("${font("@fontsource/jetbrains-mono/files/jetbrains-mono-latin-400-normal.woff2")}"); }
@page { size: 210mm 297mm; margin: 0; }
* { box-sizing: border-box; margin: 0; padding: 0; }
html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body { font: 400 9.5pt/1.5 Inter; color: #f4f4f5; background: #0a0a0a; }
section { position: relative; width: 210mm; height: 297mm; padding: 15mm 16mm 0; overflow: hidden; break-after: page; background: radial-gradient(110mm 70mm at 0 0, #6366f126, transparent), radial-gradient(110mm 70mm at 100% 0, #ec489914, transparent), #0a0a0a; }
section:last-child { break-after: auto; }
header { display: flex; align-items: center; gap: 2.2mm; font-weight: 600; font-size: 10pt; letter-spacing: -.01em; }
header .kicker { margin-left: auto; font-weight: 400; font-size: 8.5pt; color: #a1a1aa; }
h1, h2, h3 { font-weight: 600; letter-spacing: -.025em; }
h2 { font-size: 23pt; line-height: 1.15; margin-top: 9mm; max-width: 165mm; }
.intro { color: #a1a1aa; font-size: 10pt; margin: 3mm 0 6mm; max-width: 160mm; }
footer { position: absolute; left: 16mm; right: 16mm; bottom: 9mm; display: flex; justify-content: space-between; color: #a1a1aa; font-size: 8pt; }
.grid { display: grid; grid-template-columns: 1fr 1fr; gap: 3.2mm; }
.panel { background: #141416; border: .25mm solid #ffffff14; border-radius: 3.2mm; padding: 3.6mm 4.4mm; }
.panel h3 { font-size: 10.5pt; line-height: 1.25; letter-spacing: -.01em; }
.sub { color: #a1a1aa; font-size: 8pt; line-height: 1.3; margin: .4mm 0 2.4mm; }
.row { display: flex; align-items: center; height: 5.3mm; font-size: 8.3pt; color: #a1a1aa; }
.name { width: 16mm; flex: none; }
.track { flex: 1; display: flex; align-items: center; gap: 1.6mm; white-space: nowrap; }
.track i { height: 3mm; background: #71717a; border-radius: 0 1mm 1mm 0; flex: none; }
.track b { font-weight: 500; color: #d4d4d8; font-variant-numeric: tabular-nums; }
.track em { font-style: normal; color: #a1a1aa; }
.us, .us b { color: #f4f4f5 !important; font-weight: 600 !important; }
.us i { background: #8b8cf8; }
/* The logo's pink, one step darker: that is what passes the contrast and color blindness checks here. */
.on i { background: #e35fa3; }
.wide .name { width: 47mm; } .wide .row { height: 7.5mm; font-size: 9pt; } .wide .track i { height: 3.4mm; }
.tiles { display: grid; grid-template-columns: repeat(4, 1fr); gap: 3.2mm; margin-bottom: 3.2mm; }
.tile strong { display: block; font-size: 20pt; font-weight: 600; letter-spacing: -.03em; line-height: 1.2; }
.tile span { color: #a1a1aa; font-size: 8.3pt; line-height: 1.35; display: block; margin-top: 1mm; }
.legend { display: flex; gap: 6mm; font-size: 8.5pt; color: #d4d4d8; margin-bottom: 3mm; } .legend i { display: inline-block; width: 3mm; height: 3mm; border-radius: .8mm; margin-right: 1.6mm; vertical-align: -.4mm; }
ul { list-style: none; } li { display: grid; grid-template-columns: 44mm 1fr; gap: 5mm; padding: 3.8mm 0; border-top: .25mm solid #ffffff1a; font-size: 9.3pt; } li b { font-weight: 600; } li span { color: #c4c4cc; }
.gap { margin-top: 3.2mm; } .lines { display: block; width: 100%; } .lines text { font-size: 9.5px; fill: #a1a1aa; } .legend svg { margin-right: 1.6mm; vertical-align: -.5mm; } .note { color: #a1a1aa; font-size: 8pt; margin-top: 2.5mm; }
.five .name { width: 35mm; } .five .row { height: 6mm; }
.pair .row { height: 4.7mm; } .pair .bars { margin-bottom: 0; } .pair .track i { height: 3mm; } .pair .name { width: 21mm; }
table { width: 100%; border-collapse: collapse; font-size: 8.2pt; } th, td { text-align: right; padding: .5mm 2mm; line-height: 1.45; border-top: .25mm solid #ffffff14; font-variant-numeric: tabular-nums; color: #c4c4cc; } th { color: #a1a1aa; font-weight: 500; border: 0; } td:first-child { text-align: left; color: #f4f4f5; padding-left: 0; } .best { color: #f4f4f5; font-weight: 700; }
.cap { font-size: 10.5pt; margin: 4.2mm 0 1mm; letter-spacing: -.01em; }
pre { font: 8.4pt/1.7 Mono; background: #141416; border: .25mm solid #ffffff14; border-radius: 3.2mm; padding: 4mm 5mm; color: #d4d4d8; margin-top: 3mm; }
.cover { padding: 24mm 20mm; background: radial-gradient(150mm 120mm at 0 0, #6366f14d, transparent), radial-gradient(150mm 120mm at 100% 35%, #ec489926, transparent), radial-gradient(160mm 90mm at 40% 100%, #0ea5e91f, transparent), #0a0a0a; }
.cover .brand { display: flex; align-items: center; gap: 4mm; font-size: 19pt; font-weight: 600; letter-spacing: -.025em; }
.cover h1 { font-size: 45pt; line-height: 1.04; margin-top: 40mm; letter-spacing: -.04em; }
.cover .lead { font-size: 13pt; line-height: 1.5; color: #c4c4cc; margin-top: 7mm; max-width: 135mm; }
.cover .hero { margin-top: 20mm; display: flex; align-items: flex-end; gap: 7mm; } .cover .hero strong { font-size: 76pt; line-height: .85; font-weight: 600; letter-spacing: -.05em; } .cover .hero span { max-width: 74mm; color: #d4d4d8; font-size: 11pt; line-height: 1.4; }
.cover .manta { position: absolute; right: -30mm; bottom: 2mm; opacity: .2; transform: rotate(-16deg); }
.cover .meta { position: absolute; left: 20mm; bottom: 20mm; color: #c4c4cc; font-size: 9.5pt; line-height: 1.7; }
`;

/** The page as a PDF, by Chrome or Edge. */
export function print(html, file) {
  const out = resolve(file);
  rmSync(out, { force: true }); // stops here if another program holds it: the browser would say nothing
  const browser = [process.env.CHROME, "C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/chromium"].find((p) => p && existsSync(p));
  if (!browser) throw new Error("Chrome or Edge not found: give its path in CHROME");
  const dir = mkdtempSync(join(tmpdir(), "stingray-report-"));
  try {
    writeFileSync(join(dir, "report.html"), html);
    execFileSync(browser, ["--headless=new", "--disable-gpu", "--no-first-run", `--user-data-dir=${join(dir, "profile")}`, "--allow-file-access-from-files", "--no-pdf-header-footer", "--virtual-time-budget=5000", `--print-to-pdf=${out}`, pathToFileURL(join(dir, "report.html")).href], { stdio: "ignore", timeout: 60_000 });
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
  return `${out} ${Math.round(statSync(out).size / 1024)} KB`;
}
