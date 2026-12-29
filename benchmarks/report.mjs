/** Makes the PDF report from results/*.json, in Stingray's own look: node benchmarks/report.mjs [it|en] [out.pdf] (needs Chrome or Edge). */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const LANG = process.argv[2] ?? "it";
if (!["it", "en"].includes(LANG)) throw new Error("The language is it or en");
const L = (it, en) => (LANG === "it" ? it : en);
const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROOT = join(HERE, "..");
const read = (name) => JSON.parse(readFileSync(join(HERE, "results", `${name}.json`), "utf8"));
const SIZES = [10_000, 100_000, 1_000_000, 10_000_000];
/** For each size: everyone, Stingray with its cache, Stingray without its text index. */
const main = SIZES.map((x) => read(x)), cached = SIZES.map((x) => read(`${x}-cached`)), plain = SIZES.map((x) => read(`${x}-plain`));
const all = [...main, ...cached, ...plain];
const [small, , , big] = main;

// The logo and its colors come from the panel, so the report follows them.
const logoSource = readFileSync(join(ROOT, "web/src/components/Logo.tsx"), "utf8");
const LOGO = /LOGO_PATH = "([^"]+)"/.exec(logoSource)[1];
const [FROM, TO] = [/from: "(#\w+)"/, /to: "(#\w+)"/].map((r) => r.exec(logoSource)[1]);
const font = (path) => pathToFileURL(join(ROOT, "node_modules", path)).href;

const IDS = ["stingray", "directus", "payload", "strapi"];
const TESTS = {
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
const n = (x, digits = 0) => x.toLocaleString(L("it-IT", "en-GB"), { minimumFractionDigits: digits, maximumFractionDigits: digits, useGrouping: "always" });
const ms = (x) => n(x, x < 10 ? 2 : 0);
const rate = (x) => n(x, x < 1 ? 2 : x < 10 ? 1 : 0);
const sizeName = (x) => (x < 1e6 ? n(x) : L(`${x / 1e6} ${x === 1e6 ? "milione" : "milioni"}`, `${x / 1e6} million`));
const median = (list) => { const s = [...list].sort((a, b) => a - b); return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
const value = (r, id, test, key) => r.systems[id].scenarios[test]?.[key] ?? null;
const failed = (r, id, test) => !!r.systems[id].scenarios[test]?.failed;
const lead = (r, test) => value(r, "stingray", test, "rps") / Math.max(...IDS.slice(1).map((id) => value(r, id, test, "rps") ?? 0));
const leads = main.map((r) => Object.keys(TESTS).map((t) => lead(r, t)));
const heroes = leads.map(median), hero = heroes[3];
if (leads.flat().some((x) => !(x > 1))) throw new Error("Stingray is not first everywhere: the text of the report says so, rewrite it");

const mark = (size, id) => `<svg viewBox="0 0 32 32" width="${size}" height="${size}"><defs><linearGradient id="${id}" x1="0" x2="1" y1="0" y2="1"><stop offset="0" stop-color="${FROM}"/><stop offset="1" stop-color="${TO}"/></linearGradient></defs><path d="${LOGO}" fill="url(#${id})"/></svg>`;
const NONE = { failed: L("nessuna risposta", "no answer"), impossible: L("non possibile", "not possible") };
/** Bars that share a baseline; each panel has its own scale unless `max` says otherwise. */
const bars = (rows, format, max = Math.max(...rows.map((r) => r.value ?? 0))) => {
  return `<div class="bars">${rows.map((r) => `<div class="row ${r.cls ?? ""}"><span class="name">${r.name}</span><span class="track">${r.value === null ? `<em>${r.failed ? NONE.failed : NONE.impossible}</em>` : `<i style="width:${Math.max((r.value / max) * 80, 0.6)}%"></i><b>${format(r.value)}</b>`}</span></div>`).join("")}</div>`;
};
/** Requests per second as the records grow: both scales are logarithmic, a flat line means no slowdown. */
const LINES = { stingray: ["#8b8cf8", (x, y) => `<circle cx="${x}" cy="${y}" r="4"/>`], directus: ["#c98500", (x, y) => `<rect x="${x - 3.6}" y="${y - 3.6}" width="7.2" height="7.2"/>`], payload: ["#e35fa3", (x, y) => `<path d="M${x} ${y - 4.6}l4.4 7.8h-8.8z"/>`], strapi: ["#199e70", (x, y) => `<path d="M${x} ${y - 5}l5 5l-5 5l-5-5z"/>`] };
const growth = (test) => {
  const [low, high] = [0.05, 6000], X = (i) => 48 + i * 77, Y = (v) => 12 + (1 - Math.log(v / low) / Math.log(high / low)) * 130;
  const ticks = [0.1, 1, 10, 100, 1000].map((v) => `<line x1="34" x2="300" y1="${Y(v)}" y2="${Y(v)}" stroke="#ffffff14"/><text x="28" y="${Y(v) + 3.5}" text-anchor="end">${n(v, v < 1 ? 1 : 0)}</text>`).join("");
  const lines = [...IDS].reverse().map((id) => {
    const [color, shape] = LINES[id], points = main.map((r, i) => [X(i), value(r, id, test, "rps"), failed(r, id, test)]);
    const good = points.filter((q) => q[1] !== null);
    if (!good.length) return "";
    const lost = points.filter((q) => q[2]).map(([x]) => { const px = x + (IDS.indexOf(id) - 2) * 13; return `<path d="M${px - 3.6} 147.4l7.2 7.2m0-7.2l-7.2 7.2" stroke="${color}" stroke-width="2.2"/>`; }).join("");
    return `<polyline points="${good.map(([x, v]) => `${x},${Y(v)}`).join(" ")}" fill="none" stroke="${color}" stroke-width="2"/><g fill="${color}" stroke="#141416" stroke-width="1.5">${good.map(([x, v]) => shape(x, Y(v))).join("")}</g>${lost}`;
  }).join("");
  return `<svg class="lines" viewBox="0 0 306 174">${ticks}${SIZES.map((x, i) => `<text x="${X(i)}" y="170" text-anchor="middle">${sizeName(x)}</text>`).join("")}${lines}</svg>`;
};
const key = `<div class="legend">${IDS.map((id) => `<span><svg viewBox="0 0 12 12" width="3.4mm" height="3.4mm" fill="${LINES[id][0]}">${LINES[id][1](6, 6)}</svg>${big.systems[id].name}</span>`).join("")}<span><svg viewBox="0 0 12 12" width="3.4mm" height="3.4mm"><path d="M2 2l8 8m0-8l-8 8" stroke="#d4d4d8" stroke-width="2"/></svg>${L("Nessuna risposta in 60 secondi", "No answer in 60 seconds")}</span></div>`;
const systems = (get, lost = () => false) => IDS.map((id) => ({ name: big.systems[id].name, value: get(id), failed: lost(id), cls: id === "stingray" ? "us" : "" }));
const panel = (title, sub, body, cls = "") => `<div class="panel ${cls}"><h3>${title}</h3><p class="sub">${sub}</p>${body}</div>`;
const grid = (r, key, format) => `<div class="grid">${Object.entries(TESTS).map(([t, [title, sub]]) => panel(title, sub, bars(systems((id) => value(r, id, t, key), (id) => failed(r, id, t)), format))).join("")}</div>`;

let pageNumber = 0;
const page = (kicker, title, intro, body) => `<section><header>${mark(20, `m${++pageNumber}`)}<span>Stingray</span><span class="kicker">${kicker}</span></header><h2>${title}</h2><p class="intro">${intro}</p>${body}<footer><span>Benchmark 2026 · Stingray ${big.systems.stingray.version}</span><span>${pageNumber + 1}</span></footer></section>`;
const table = (title, r, key, format, lowIsBest) => `<h3 class="cap">${title}</h3><table><thead><tr><th></th>${IDS.map((id) => `<th>${r.systems[id].name}</th>`).join("")}</tr></thead><tbody>${Object.entries(TESTS).map(([t, [name]]) => {
  const list = IDS.map((id) => value(r, id, t, key)), best = (lowIsBest ? Math.min : Math.max)(...list.filter((x) => x !== null));
  return `<tr><td>${name}</td>${list.map((x, i) => `<td class="${x === best && x !== null ? "best" : ""}">${x !== null ? format(x) : failed(r, IDS[i], t) ? "✕" : r.systems[IDS[i]].scenarios[t]?.alone ? "·" : "–"}</td>`).join("")}</tr>`;
}).join("")}</tbody></table>`;

const S = (r, t, key = "rps") => value(r, "stingray", t, key);
const kept = (id, t) => (value(big, id, t, "rps") === null ? null : (value(big, id, t, "rps") / value(small, id, t, "rps")) * 100);
const percent = (x) => `${n(x)}%`;
// A question that got no answer twice was not asked a third time.
const measures = all.reduce((sum, r) => sum + Object.values(r.systems).reduce((a, s) => a + Object.values(s.scenarios).reduce((b, x) => b + (x.failed ? 2 : x.rpsRounds.length), 0), 0), 0);
const unsteady = all.reduce((sum, r) => sum + r.unsteady, 0);
const date = new Date(all.map((r) => r.date).sort().at(-1)).toLocaleDateString(L("it-IT", "en-GB"), { day: "numeric", month: "long", year: "numeric" });
const list = (items) => `<ul>${items.map(([b, t]) => `<li><b>${b}</b><span>${t}</span></li>`).join("")}</ul>`;

const cacheTests = Object.entries(TESTS).filter(([t]) => !["create", "update"].includes(t));
const html = `<!doctype html><html lang="${LANG}"><meta charset="utf-8"><title>${L("Benchmark Stingray 2026", "Stingray benchmark 2026")}</title><style>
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
</style><body>
<section class="cover"><div class="manta">${mark("145mm", "bg")}</div><div class="brand">${mark("13mm", "cover")}Stingray</div>
<h1>${L(`Quattro CMS,<br>lo stesso computer.`, `Four CMSs,<br>one computer.`)}</h1><p class="lead">${L(`Stingray, Directus, Payload e Strapi a confronto: da 10.000 a 10 milioni di record, con gli stessi dati e le stesse domande.`, `Stingray, Directus, Payload and Strapi compared: from 10,000 to 10 million records, with the same data and the same questions.`)}</p>
<div class="hero"><strong>${n(hero, 1)}×</strong><span>${L(`la velocità del secondo classificato, in richieste al secondo: mediana di dieci prove con 10 milioni di record`, `the speed of the runner-up, in requests per second: median of ten tests with 10 million records`)}</span></div>
<p class="meta">${IDS.map((id) => `${big.systems[id].name} ${big.systems[id].version}`).join(" · ")}<br>${L(`Misure del ${date}, eseguite dall'autore di Stingray`, `Measured on ${date} by the author of Stingray`)}</p></section>

${page(L("In breve", "At a glance"), L("Primo in tutte le dieci prove, da 10.000 a 10 milioni di record", "First in all ten tests, from 10,000 to 10 million records"), L(`Il vantaggio tipico resta simile a ogni scala: ${heroes.map((x) => `${n(x, 1)}×`).join(", ")} il secondo classificato, da 10.000 a 10 milioni.`, `The typical lead is similar at every size: ${heroes.map((x) => `${n(x, 1)}×`).join(", ")} the runner-up, from 10,000 to 10 million.`), `
<div class="tiles">${[[`${ms(S(big, "byId", "ms"))} ms`, L("per leggere un record tra 10 milioni", "to read one record out of 10 million")], [`${ms(S(big, "contains", "ms"))} ms`, L("per trovare un testo in 10 milioni di titoli, con l'indice di testo", "to find a text in 10 million titles, with the text index")], [`${n(big.systems.stingray.startMs / 1000, 1)} s`, L("per avviarsi e rispondere", "to start and answer")], [`${big.systems.stingray.idleMB} MB`, L("di memoria appena avviato", "of memory right after the start")]].map(([a, b]) => `<div class="panel tile"><strong>${a}</strong><span>${b}</span></div>`).join("")}</div>
${panel(L("Quante volte più veloce del secondo classificato", "How many times the speed of the runner-up"), L("Richieste al secondo di Stingray divise per quelle del migliore degli altri tre, 10 milioni di record. La ricerca di testo non c'è: a questa scala risponde solo Stingray.", "Stingray's requests per second divided by those of the best of the other three, 10 million records. Text search is left out: at this size only Stingray answers."), bars(Object.entries(TESTS).filter(([t]) => t !== "contains").map(([t, [name]]) => ({ name, value: lead(big, t), cls: "us" })), (x) => `${n(x, 1)}×`), "wide")}
<div class="gap">${list([
  [L("Relazioni", "Relations"), L(`10 autori con i loro 5 post, con 10 milioni di record: ${rate(S(big, "authorsWithPosts"))} richieste al secondo, contro ${rate(value(big, "payload", "authorsWithPosts", "rps"))} di Payload. Directus non risponde entro 60 secondi.`, `10 authors with their 5 posts, with 10 million records: ${rate(S(big, "authorsWithPosts"))} requests per second, against ${rate(value(big, "payload", "authorsWithPosts", "rps"))} for Payload. Directus gives no answer within 60 seconds.`)],
  [L("Ricerca di testo", "Text search"), L("Il vantaggio viene dall'indice di testo della 0.3.2, da attivare sul campo. Senza, anche Stingray è lento: una pagina è dedicata a questo.", "The lead comes from the text index of 0.3.2, to be turned on for the field. Without it Stingray is slow too: one page is about this.")],
  [L("Punto debole", "Weak spot"), L(`Con l'indice di testo le creazioni rallentano al crescere dei dati: da ${rate(S(small, "create"))} a ${rate(S(big, "create"))} al secondo. Senza, a 10 milioni sono ${rate(S(plain[3], "create"))}.`, `With the text index, creating slows down as the records grow: from ${rate(S(small, "create"))} to ${rate(S(big, "create"))} per second. Without it, with 10 million, it is ${rate(S(plain[3], "create"))}.`)],
])}</div>`)}

${page(L("Crescita", "Growth"), L("Da 10.000 a 10 milioni di record", "From 10,000 to 10 million records"), L("Richieste al secondo, più in alto è meglio. Ogni riga della griglia vale dieci volte quella sotto; una linea piatta vuol dire nessun rallentamento.", "Requests per second, higher is better. Each grid line is ten times the one below; a flat line means no slowdown."), `${key}
<div class="grid">${["byId", "withRelations", "byTag", "authorsWithPosts", "contains", "create"].map((t) => panel(TESTS[t][0], t === "contains" ? L("Stingray con l'indice di testo", "Stingray with its text index") : TESTS[t][1], growth(t))).join("")}</div>`)}

${page(L("Crescita", "Growth"), L("Che cosa rallenta, e perché", "What slows down, and why"), L("Velocità rimasta con 10 milioni di record, in percentuale di quella con 10.000. 100% vuol dire nessun rallentamento.", "Speed left with 10 million records, as a percentage of that with 10,000. 100% means no slowdown."), `
<div class="grid">${["withRelations", "byTag", "authorsWithPosts", "create"].map((t) => panel(TESTS[t][0], TESTS[t][1], bars(systems((id) => kept(id, t), (id) => failed(big, id, t)), (x) => (x < 1 ? L("meno dell'1%", "less than 1%") : percent(x)), 110))).join("")}</div>
<div class="gap">${list([
  [L("Filtro per tag", "Filter by tag"), L(`Con 10 milioni di record ogni tag ha 150.000 post. Directus e Payload passano a risposte da secondi, e con 16 richieste insieme non rispondono entro 60. Stingray (${rate(S(big, "byTag"))} al secondo) e Strapi (${rate(value(big, "strapi", "byTag", "rps"))}) tengono.`, `With 10 million records each tag has 150,000 posts. Directus and Payload go to answers that take seconds, and with 16 requests at a time they give none within 60. Stingray (${rate(S(big, "byTag"))} per second) and Strapi (${rate(value(big, "strapi", "byTag", "rps"))}) hold.`)],
  [L("Autori con i post", "Authors with posts"), L("Ogni autore ha 100.000 post. Directus rallenta con il loro numero, Stingray e Payload no.", "Each author has 100,000 posts. Directus slows down with their number, Stingray and Payload do not.")],
  [L("Creazione in Strapi", "Create in Strapi"), L(`Per ogni nuovo post cerca la posizione più alta tra tutti quelli dello stesso autore: ${ms(value(big, "strapi", "create", "ms"))} ms con 100.000 post per autore. Con molti autori e pochi post ciascuno pesa meno.`, `For each new post it looks for the highest position among all those of the same author: ${ms(value(big, "strapi", "create", "ms"))} ms with 100,000 posts per author. With many authors and few posts each it weighs less.`)],
  [L("Le altre prove", "The other tests"), L("Letture semplici, liste ordinate e modifiche cambiano poco per tutti: gli indici fanno il loro lavoro.", "Simple reads, sorted lists and updates change little for everyone: the indexes do their job.")],
])}</div>`)}

${[3, 2, 1, 0].map((i) => page(L(`${sizeName(SIZES[i])}${i > 1 ? " di" : ""} record`, `${sizeName(SIZES[i])} records`), L("Richieste al secondo", "Requests per second"), L("Sedici richieste sempre in corso. Barra più lunga, risultato migliore. Ogni riquadro ha la propria scala.", "Sixteen requests always in progress. Longer bars are better. Each panel has its own scale."), grid(main[i], "rps", rate) + (IDS.some((id) => Object.values(main[i].systems[id].scenarios).some((x) => x.alone)) ? `<p class="note">${L("Sotto 1 al secondo: domande così lente che sono state fatte una alla volta. Nessuna risposta: oltre 60 secondi.", "Below 1 per second: questions so slow that they were asked one at a time. No answer: more than 60 seconds.")}</p>` : ""))).join("\n")}
${page(L("10 milioni di record", "10 million records"), L("Tempo di una risposta", "Time for one answer"), L("Millisecondi, una richiesta alla volta, valore mediano. Barra più corta, risultato migliore. Ogni riquadro ha la propria scala.", "Milliseconds, one request at a time, median. Shorter bars are better. Each panel has its own scale."), grid(big, "ms", ms))}

${page(L("Ricerca di testo", "Text search"), L("Con l'indice e senza", "With the index and without"), L("Millisecondi per trovare un testo raro nel titolo, una ricerca alla volta. Barra più corta, risultato migliore. Ogni riquadro ha la propria scala.", "Milliseconds to find a rare text in the title, one search at a time. Shorter bars are better. Each panel has its own scale."), `
<div class="grid">${main.map((r, i) => panel(L(`${sizeName(SIZES[i])}${i > 1 ? " di" : ""} record`, `${sizeName(SIZES[i])} records`), L("Millisecondi", "Milliseconds"), bars([{ name: "Stingray", value: S(r, "contains", "ms"), cls: "us" }, { name: L("Stingray senza indice", "Stingray, no index"), value: S(plain[i], "contains", "ms"), failed: failed(plain[i], "stingray", "contains") }, ...IDS.slice(1).map((id) => ({ name: r.systems[id].name, value: value(r, id, "contains", "ms"), failed: failed(r, id, "contains") }))], ms), "five")).join("")}</div>
<div class="gap">${list([
  [L("Che cosa si confronta", "What is compared"), L("Stingray ha un'opzione per campo che crea un indice di testo. Negli altri tre, su SQLite, non ne abbiamo trovata una equivalente: leggono tutta la tabella.", "Stingray has an option for each field that makes a text index. In the other three, on SQLite, we found no equivalent: they read the whole table.")],
  [L("Senza indice", "Without the index"), L(`È lo stato di un campo appena creato. Con 10.000 record bastano ${ms(S(plain[0], "contains", "ms"))} ms, con 1 milione ne servono ${ms(S(plain[2], "contains", "ms"))}, e a 10 milioni non risponde nemmeno Stingray entro 60 secondi.`, `This is how a new field starts. With 10,000 records it takes ${ms(S(plain[0], "contains", "ms"))} ms, with 1 million ${ms(S(plain[2], "contains", "ms"))}, and with 10 million Stingray gives no answer within 60 seconds either.`)],
  [L("Che cosa costa", "What it costs"), L(`Le scritture: con 10 milioni di record, ${rate(S(big, "create"))} creazioni al secondo invece di ${rate(S(plain[3], "create"))}.`, `Writes: with 10 million records, ${rate(S(big, "create"))} creations per second instead of ${rate(S(plain[3], "create"))}.`)],
  [L("Quando non aiuta", "When it does not help"), L("Testi di uno o due caratteri, o presenti in moltissimi record: Stingray torna a leggere la tabella. Qui i testi cercati sono rari.", "Texts of one or two characters, or found in very many records: Stingray goes back to reading the table. The texts searched here are rare.")],
])}</div>`)}

${page("Cache", L("Stingray con la cache accesa", "Stingray with its cache on"), L("Richieste al secondo con 10 milioni di record. Vale dove molti visitatori chiedono le stesse pagine. Nel confronto con gli altri la cache è sempre spenta.", "Requests per second with 10 million records. It applies where many visitors ask for the same pages. In the comparison with the others the cache is always off."), `
<div class="legend"><span><i style="background:#8b8cf8"></i>${L(`Cache spenta`, `Cache off`)}</span><span><i style="background:#e35fa3"></i>${L(`Cache accesa`, `Cache on`)}</span></div>
<div class="grid pair">${cacheTests.map(([t, [title, sub]]) => panel(title, sub, bars([{ name: L("Spenta", "Off"), value: S(big, t), cls: "us" }, { name: L("Accesa", "On"), value: S(cached[3], t), cls: "us on" }], rate))).join("")}</div>
<h3 class="cap">${L("Richieste al secondo a ogni dimensione, cache spenta e accesa", "Requests per second at every size, cache off and on")}</h3>
<table class="tight"><thead><tr><th></th>${SIZES.map((x) => `<th colspan="2">${sizeName(x)}</th>`).join("")}</tr></thead><tbody>${Object.entries(TESTS).map(([t, [name]]) => `<tr><td>${name}</td>${SIZES.map((_, i) => `<td>${rate(S(main[i], t))}</td><td class="best">${rate(S(cached[i], t))}</td>`).join("")}</tr>`).join("")}</tbody></table>
`)}

${page(L("Risorse", "Resources"), L("Avvio e memoria", "Start and memory"), L("Ogni CMS appena installato, in modalità produzione, con 10 milioni di record nel database. Barra più corta, risultato migliore.", "Each CMS freshly installed, in production mode, with 10 million records in the database. Shorter bars are better."), `
${panel(L("Avvio", "Start"), L("Secondi dal lancio alla prima risposta", "Seconds from launch to the first answer"), bars(systems((id) => big.systems[id].startMs / 1000), (x) => n(x, 1)), "wide")}
<div class="gap">${panel(L("Memoria a riposo", "Memory when idle"), L("MB appena avviato", "MB right after the start"), bars(systems((id) => big.systems[id].idleMB), n), "wide")}</div>
<div class="gap">${panel(L("Memoria dopo il carico", "Memory after the load"), L("MB alla fine di tutte le prove", "MB at the end of all the tests"), bars(systems((id) => big.systems[id].busyMB), n), "wide")}</div>
<div class="gap">${list([[L("Avvio", "Start"), L("Conta quando il server si riavvia: aggiornamenti, modifiche, macchine che si accendono al bisogno. Non dipende dal numero di record.", "It matters when the server restarts: updates, changes, machines that start on demand. It does not depend on the number of records.")], [L("Memoria", "Memory"), L(`Dopo il carico Payload ne usa meno: ${big.systems.payload.busyMB} MB contro ${big.systems.stingray.busyMB}. Chi non ha risposto a una domanda è stato riavviato, e la sua memoria riparte da zero.`, `After the load Payload uses less: ${big.systems.payload.busyMB} MB against ${big.systems.stingray.busyMB}. A system that gave no answer to a question was started again, and its memory starts over.`)]])}</div>`)}

${page(L("Limiti", "Limits"), L("Da leggere prima di citare un numero", "Read this before quoting a number"), L("Un benchmark risponde solo alla domanda che fa. Questo misura le API REST, su un solo computer, con SQLite.", "A benchmark only answers the question it asks. This one measures the REST APIs, on one computer, with SQLite."), list([
  [L("Chi ha misurato", "Who measured"), L("L'autore di Stingray. Il codice è pubblico proprio perché altri possano rifare le prove e correggerle.", "The author of Stingray. The code is public precisely so that others can repeat the tests and correct them.")],
  [L("Solo SQLite", "SQLite only"), L("Directus, Payload e Strapi in produzione girano spesso su PostgreSQL, che qui non è misurato. Stingray funziona solo su SQLite.", "In production Directus, Payload and Strapi often run on PostgreSQL, which is not measured here. Stingray only runs on SQLite.")],
  [L("Un portatile", "One laptop"), `${big.cpu.replace(/\((R|TM)\)/g, "")}, ${2 * Math.ceil(big.memoryGB / 2)} GB, Windows 11. ${L("CMS e generatore di carico dividono la stessa macchina: su un server i valori assoluti cambiano. A coperchio chiuso il processore era circa il 25% più lento, per tutti.", "The CMS and the load generator share the same machine: on a server the absolute values change. With the lid closed the processor was about 25% slower, for everyone.")}`],
  [L("Scritture", "Writes"), L("Stingray attiva la modalità WAL di SQLite, più veloce. Gli altri usano quella con cui arrivano: parte della differenza può venire da qui.", "Stingray turns on SQLite's WAL mode, which is faster. The others use the mode they come with: part of the difference may come from this.")],
  ["Payload", L("Nelle prove con autore e tag, e con gli autori e i loro post, conta anche il totale dei record: le sue pagine lo richiedono.", "In the tests with author and tags, and with authors and their posts, it also counts the total number of records: its pages need it.")],
  ["Strapi", L("Non permette di limitare i post di ciascun autore, quindi quella prova non è possibile.", "It cannot limit the posts of each author, so that test is not possible.")],
  [L("Un solo modello di dati", "One data model"), L("Solo 100 autori e 200 tag: con 10 milioni di record ognuno ha moltissimi post. È un caso duro per chi li scorre tutti; con più autori e tag i distacchi si riducono.", "Only 100 authors and 200 tags: with 10 million records each has a great many posts. It is a hard case for systems that go through them all; with more authors and tags the gaps shrink.")],
  [L("10 milioni di record", "10 million records"), L("Le domande che non stanno in memoria leggono il disco, e i loro tempi variano molto da un giro all'altro: contano gli ordini di grandezza.", "Questions that do not fit in memory read the disk, and their times vary a lot between rounds: what counts is the order of magnitude.")],
  [L("Non misurato", "Not measured"), L("Pannelli di amministrazione, caricamento di file, permessi degli utenti comuni, GraphQL, plugin, ricerca full-text.", "Admin panels, file uploads, permissions of ordinary users, GraphQL, plugins, full-text search.")],
  ["Sanity", L("Non c'è: è un servizio ospitato e i suoi termini d'uso, al punto 1.5(g), non permettono di usarlo per benchmark.", "Not included: it is a hosted service, and its terms of use, point 1.5(g), do not allow using it for benchmarks.")],
]))}

${page(L("Metodo", "Method"), L("Come è reso equo", "How it is made fair"), L(`${n(measures)} misure in tutto, ${unsteady || "nessuna"} prese con il computer sotto il suo passo migliore, anche dopo i nuovi tentativi. Ogni valore è la mediana di tre giri.`, `${n(measures)} measurements in all, ${unsteady || "none"} taken with the computer below its best pace, even after new attempts. Each value is the median of three rounds.`), `${list([
  [L("Stessi dati", "Same data"), L("100 autori, 200 tag, post con circa 1 KB di testo, un autore e tre tag ciascuno. Nessun elemento casuale.", "100 authors, 200 tags, posts with about 1 KB of text, one author and three tags each. Nothing is random.")],
  [L("Stesso inizio", "Same start"), L("Fino a 100.000 record ogni giro riparte da una copia dei dati: le creazioni di un giro non pesano sul successivo. Oltre pesano meno del 5%.", "Up to 100,000 records each round starts from a copy of the data, without what the last one created. Above that, it adds less than 5%.")],
  [L("Stesse domande", "Same questions"), L("Attraverso le API REST di ciascuno, con una chiave o un token, chiedendo gli stessi campi.", "Through each system's REST API, with a key or a token, asking for the same fields.")],
  [L("Stesse risposte", "Same answers"), L("Prima di misurare, 43 controlli confrontano ogni CMS con il risultato atteso. Chi risponde altro non viene misurato.", "Before measuring, 43 checks compare the systems with the expected results. One that answers something else is not measured.")],
  [L("Stessi indici", "Same indexes"), L("Su slug, data e categoria con data. Directus non ne crea sulle relazioni: sono stati aggiunti.", "On slug, date, and category with date. Directus makes none on relations: they were added.")],
  [L("Tempo massimo", "Time limit"), L("60 secondi per risposta. Chi li supera due volte risulta senza risposta. Le domande oltre 2,5 secondi si fanno una alla volta.", "60 seconds for an answer. A system that goes over twice counts as giving none. Questions that take more than 2.5 seconds are asked one at a time.")],
  [L("Stesso Node", "Same Node"), L(`Versione ${big.node.slice(1)}, richiesta da Directus 12, in modalità produzione.`, `Version ${big.node.slice(1)}, which Directus 12 requires, in production mode.`)],
  [L("Niente extra", "No extra work"), L("Per tutti: nessuna cache delle risposte, revisione, bozza, registro attività o riga di log a richiesta.", "No cached answers, revisions, drafts, activity log or line per request.")],
  ["Directus", L("Senza il limitatore che risponde 503 quando il server è carico: i rifiuti conterebbero come risposte.", "Without the limiter that answers 503 when the server is busy: refusals would count as answers.")],
  [L("Uno alla volta", "One at a time"), L("In ordine diverso a ogni giro, dopo un riscaldamento. Un calcolo fisso prima e dopo ogni misura rivela se il computer ha rallentato: in quel caso si ripete.", "In a different order each round, after a warm-up. If a fixed calculation shows that the computer slowed down, the measurement is repeated.")],
])}<h3 class="cap">${L(`Per rifarlo`, `To repeat it`)}</h3><pre>git clone https://github.com/K127Studio/StingRay
node benchmarks/run.mjs install
node benchmarks/run.mjs seed 1000000
node benchmarks/run.mjs check
node benchmarks/run.mjs measure 3</pre>`)}

${[3, 2, 1, 0].map((i) => page(L("Tabelle", "Tables"), L(`${sizeName(SIZES[i])}${i > 1 ? " di" : ""} record, tutti i numeri`, `${sizeName(SIZES[i])} records, all the numbers`), L("In evidenza il migliore di ogni riga.", "The best of each row is highlighted.") + (i > 1 ? L(" ✕: nessuna risposta in 60 secondi. ·: troppo lento per 16 richieste insieme.", " ✕: no answer in 60 seconds. ·: too slow for 16 requests at a time.") : ""), table(L("Richieste al secondo, 16 insieme", "Requests per second, 16 at a time"), main[i], "rps", rate) + table(L("Millisecondi, una richiesta alla volta (mediana)", "Milliseconds, one request at a time (median)"), main[i], "ms", ms, true) + table(L("Millisecondi, 16 insieme (95 richieste su 100 entro questo tempo)", "Milliseconds, 16 at a time (95 requests out of 100 within this time)"), main[i], "p95", (x) => n(x, x < 10 ? 1 : 0), true))).join("\n")}
</body></html>`;

const out = resolve(process.argv[3] ?? join(HERE, `stingray-benchmark-2026-extended${L("", "-en")}.pdf`));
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
console.log(out, Math.round(statSync(out).size / 1024), "KB; leads:", heroes.map((x) => x.toFixed(1)).join(" "));
