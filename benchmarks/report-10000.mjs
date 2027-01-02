/** The PDF report of the measures with 10,000 records on both databases, from results/{sqlite,postgres}-0.5.0-10000.json: node benchmarks/report-10000.mjs [it|en] [out.pdf] */
import { HERE, IDS, L, LANG, TESTS, bars, css, grid, list, mark, median, ms, n, pages, panel, print, rate, read, systems, table, value } from "./look.mjs";

const lite = read("sqlite-0.5.0-10000"), post = read("postgres-0.5.0-10000"), both = [["SQLite", lite], ["PostgreSQL", post]];
const names = Object.keys(TESTS), title = (t) => TESTS[t][0];
const S = (r, t, key = "rps") => value(r, "stingray", t, key);
const others = (r, t, key) => IDS.slice(1).map((id) => [r.systems[id].name, value(r, id, t, key)]).filter(([, x]) => x !== null).sort((a, b) => (key === "rps" ? b[1] - a[1] : a[1] - b[1]));
/** How many times the best of the others. */
const lead = (r, t) => S(r, t) / others(r, t, "rps")[0][1];
const heroes = both.map(([, r]) => median(names.map((t) => lead(r, t))));
/** Where another system is ahead: with 16 questions together, or with one at a time. */
const behind = (key) => both.flatMap(([db, r]) => names.filter((t) => (key === "rps" ? lead(r, t) <= 1 : S(r, t, key) >= others(r, t, key)[0][1])).map((t) => `${title(t)} (${db})`));
const lost = behind("rps"), slower = behind("ms");
const count = (r) => Object.values(r.systems).reduce((a, s) => a + Object.values(s.scenarios).reduce((b, x) => b + (x.failed ? 2 : x.rpsRounds.length), 0), 0);
const measures = count(lite) + count(post), unsteady = lite.unsteady + post.unsteady;
const date = new Date([lite.date, post.date].sort().at(-1)).toLocaleDateString(L("it-IT", "en-GB"), { day: "numeric", month: "long", year: "numeric" });
const version = lite.systems.stingray.version;
const page = pages(`Benchmark 2027 · Stingray ${version} · ${L("10.000 record", "10,000 records")}`);
const more = { rps: L("Sedici richieste sempre in corso. Barra più lunga, risultato migliore. Ogni riquadro ha la propria scala.", "Sixteen requests always in progress. Longer bars are better. Each panel has its own scale."), ms: L("Millisecondi, una richiesta alla volta, valore mediano. Barra più corta, risultato migliore. Ogni riquadro ha la propria scala.", "Milliseconds, one request at a time, median. Shorter bars are better. Each panel has its own scale.") };
const resource = (key, format, by = 1) => `<div class="grid">${both.map(([db, r]) => panel(db, "", bars(systems(r, (id) => r.systems[id][key] / by), format))).join("")}</div>`;

const html = `<!doctype html><html lang="${LANG}"><meta charset="utf-8"><title>${L("Benchmark Stingray 2027, 10.000 record", "Stingray benchmark 2027, 10,000 records")}</title><style>
${css}
.five .name { width: 46mm; white-space: nowrap; }
</style><body>
<section class="cover"><div class="manta">${mark("145mm", "bg")}</div><div class="brand">${mark("13mm", "cover")}Stingray</div>
<h1>${L("Quattro CMS,<br>due database.", "Four CMSs,<br>two databases.")}</h1><p class="lead">${L("Stingray, Directus, Payload e Strapi a confronto con 10.000 record, su SQLite e su PostgreSQL: stesso computer, stessi dati, stesse domande.", "Stingray, Directus, Payload and Strapi compared with 10,000 records, on SQLite and on PostgreSQL: same computer, same data, same questions.")}</p>
<div class="hero"><strong>${n(Math.min(...heroes), 1)}×</strong><span>${L(`la velocità del migliore degli altri tre, in richieste al secondo: mediana di dieci prove su ${heroes[0] < heroes[1] ? "SQLite" : "PostgreSQL"}. Su ${heroes[0] < heroes[1] ? "PostgreSQL" : "SQLite"}: ${n(Math.max(...heroes), 1)}×`, `the speed of the best of the other three, in requests per second: median of ten tests on ${heroes[0] < heroes[1] ? "SQLite" : "PostgreSQL"}. On ${heroes[0] < heroes[1] ? "PostgreSQL" : "SQLite"}: ${n(Math.max(...heroes), 1)}×`)}</span></div>
<p class="meta">${IDS.map((id) => `${lite.systems[id].name} ${lite.systems[id].version}`).join(" · ")} · ${post.database}<br>${L(`Misure del ${date}, eseguite dall'autore di Stingray`, `Measured on ${date} by the author of Stingray`)}</p></section>

${page(L("In breve", "At a glance"), lost.length ? L(`Primo in ${20 - lost.length} confronti su 20`, `First in ${20 - lost.length} comparisons out of 20`) : L("Con sedici richieste insieme, primo in tutte le prove", "With sixteen requests at a time, first in every test"), L("Quante volte la velocità del migliore degli altri tre, prova per prova, in richieste al secondo.", "How many times the speed of the best of the other three, test by test, in requests per second."), `
${both.map(([db, r]) => `<div class="gap">${panel(db, "", bars(names.map((t) => ({ name: title(t), value: lead(r, t), cls: "us" })), (x) => `${n(x, 1)}×`), "wide five")}</div>`).join("")}
<div class="gap">${list([
  ...(lost.length ? [[L("Dove non è primo", "Where it is not first"), `${lost.join(", ")}.`]] : []),
  [L("Una richiesta alla volta", "One request at a time"), slower.length ? L(`Un altro è più veloce in: ${slower.join(", ")}.`, `Another system is faster in: ${slower.join(", ")}.`) : L("Stingray è il più veloce in tutte le prove anche così, su entrambi i database.", "Stingray is the fastest in every test this way too, on both databases.")],
  [L("Testo nel titolo", "Text in the title"), L("Su SQLite il vantaggio viene dall'indice di testo di Stingray, un'opzione del campo che negli altri non abbiamo trovato. Su PostgreSQL l'indice è lo stesso per tutti.", "On SQLite the lead comes from Stingray's text index, an option of the field that we did not find in the others. On PostgreSQL the index is the same for everyone.")],
  [L("Memoria dopo il carico", "Memory after the load"), both.map(([db, r]) => `${db}: ${IDS.map((id) => `${r.systems[id].name} ${n(r.systems[id].busyMB)} MB`).join(", ")}.`).join("<br>")],
])}</div>`)}

${both.map(([db, r]) => page(db, L("Richieste al secondo", "Requests per second"), more.rps, grid(r, "rps", rate))).join("\n")}
${both.map(([db, r]) => page(db, L("Tempo di una risposta", "Time for one answer"), more.ms, grid(r, "ms", ms))).join("\n")}

${page(L("SQLite o PostgreSQL", "SQLite or PostgreSQL"), L("Lo stesso Stingray su due database", "The same Stingray on two databases"), L("Richieste al secondo, sedici insieme. Barra più lunga, risultato migliore.", "Requests per second, sixteen at a time. Longer bars are better."), `
<div class="grid pair">${Object.entries(TESTS).map(([t, [name, sub]]) => panel(name, sub, bars([{ name: "SQLite", value: S(lite, t), cls: "us" }, { name: "PostgreSQL", value: S(post, t), cls: "us on" }], rate))).join("")}</div>`)}

${page(L("Risorse", "Resources"), L("Avvio e memoria", "Start and memory"), L("In modalità produzione. Barra più corta, risultato migliore.", "In production mode. Shorter bars are better."), `
<h3 class="cap">${L("Secondi dal lancio alla prima risposta", "Seconds from launch to the first answer")}</h3>${resource("startMs", (x) => n(x, 1), 1000)}
<h3 class="cap">${L("MB appena avviato", "MB right after the start")}</h3>${resource("idleMB", n)}
<h3 class="cap">${L("MB alla fine di tutte le prove", "MB at the end of all the tests")}</h3>${resource("busyMB", n)}
<p class="note">${L("Il processo del CMS e quelli che avvia. La memoria di PostgreSQL non è contata.", "The process of the CMS and those it starts. The memory of PostgreSQL is not counted.")}</p>`)}

${page(L("Limiti", "Limits"), L("Da leggere prima di citare un numero", "Read this before quoting a number"), L("Un benchmark risponde solo alla domanda che fa. Questo misura le API REST, su un solo computer, con pochi record.", "A benchmark only answers the question it asks. This one measures the REST APIs, on one computer, with few records."), list([
  [L("Chi ha misurato", "Who measured"), L("L'autore di Stingray. Il codice è pubblico proprio perché altri possano rifare le prove e correggerle.", "The author of Stingray. The code is public precisely so that others can repeat the tests and correct them.")],
  [L("Stingray corretto durante le prove", "Stingray corrected along the way"), L("Due serie complete, con Stingray già primo ovunque, hanno mostrato che la 0.5.0 usava più memoria della 0.4.0 su SQLite e, la prima, che leggeva un po' più piano. È stata corretta prima di uscire e tutti e quattro sono stati misurati di nuovo: su SQLite due volte, su PostgreSQL una, perché l'ultima correzione riguarda solo SQLite. Agli altri non è stata data la stessa occasione.", "Two complete series, with Stingray already first everywhere, showed that 0.5.0 used more memory than 0.4.0 on SQLite and, the first one, that it read a little more slowly. It was corrected before its release and all four were measured again: twice on SQLite, once on PostgreSQL, since the last correction only concerns SQLite. The others were not given the same chance.")],
  [L("Solo 10.000 record", "Only 10,000 records"), L("Con più record i distacchi cambiano, soprattutto nei filtri attraverso le relazioni: le serie fino a 1 e 10 milioni sono in altri due report, con versioni precedenti di Stingray.", "With more records the gaps change, above all in filters through relations: the series up to 1 and 10 million are in two other reports, with earlier versions of Stingray.")],
  [L("Un portatile", "One laptop"), `${lite.cpu.replace(/\((R|TM)\)/g, "")}, ${2 * Math.ceil(lite.memoryGB / 2)} GB, Windows 11. ${L("CMS, database e generatore di carico dividono la stessa macchina, che durante le prove rallentava il processore: contano i rapporti tra i quattro, non i valori assoluti, e non vanno confrontati con quelli degli altri report.", "The CMS, the database and the load generator share the same machine, which was slowing its processor down during the tests: what counts is how the four compare, not the absolute values, and they are not to be set against those of the other reports.")}`],
  [L("SQLite e PostgreSQL", "SQLite and PostgreSQL"), L("Misurati uno dopo l'altro, non alternati: piccole differenze tra i due possono venire dal computer.", "Measured one after the other, not in turn: small differences between the two may come from the computer.")],
  [L("Scritture su SQLite", "Writes on SQLite"), L("Stingray attiva la modalità WAL, più veloce. Gli altri usano quella con cui arrivano: parte della differenza può venire da qui.", "Stingray turns on WAL mode, which is faster. The others use the mode they come with: part of the difference may come from there.")],
  ["Payload", L("Nelle prove con autore e tag, e con gli autori e i loro post, conta anche il totale dei record: le sue pagine lo richiedono.", "In the tests with author and tags, and with authors and their posts, it also counts the total number of records: its pages need it.")],
  ["Strapi", L("Non permette di limitare i post di ciascun autore, quindi quella prova non è possibile.", "It cannot limit the posts of each author, so that test is not possible.")],
  [L("Non misurato", "Not measured"), L("Pannelli di amministrazione, file, permessi degli utenti comuni, GraphQL, plugin, e le novità della 0.5.0 per domande lente e filtri combinati: con 10.000 record quasi niente è lento.", "Admin panels, files, permissions of ordinary users, GraphQL, plugins, and what 0.5.0 brings for slow questions and combined filters: with 10,000 records hardly anything is slow.")],
  ["Sanity", L("Non c'è: i suoi termini d'uso, al punto 1.5(g), non permettono di usarlo per benchmark.", "Not included: its terms of use, point 1.5(g), do not allow using it for benchmarks.")],
]))}

${page(L("Metodo", "Method"), L("Come è reso equo", "How it is made fair"), L(`${n(measures)} misure, ${unsteady || "nessuna"} prese con il computer sotto il suo passo migliore anche dopo nuovi tentativi. Ogni valore è la mediana di tre giri.`, `${n(measures)} measurements, ${unsteady || "none"} taken with the computer below its best pace even after new attempts. Each value is the median of three rounds.`), `${list([
  [L("Stessi dati", "Same data"), L("100 autori, 200 tag, 10.000 post con circa 1 KB di testo, un autore e tre tag ciascuno. Nessun elemento casuale.", "100 authors, 200 tags, 10,000 posts with about 1 KB of text, one author and three tags each. Nothing is random.")],
  [L("Stessi indici", "Same indexes"), L("Su slug, data, categoria con data; su PostgreSQL anche di testo (pg_trgm) sul titolo. Directus non ne crea sulle relazioni: sono stati aggiunti.", "On slug, date, category with date; on PostgreSQL also a text index (pg_trgm) on the title. Directus makes none on relations: they were added.")],
  [L("Stesse risposte", "Same answers"), L("Prima di misurare, 43 controlli su ogni database confrontano i CMS con il risultato atteso.", "Before measuring, 43 checks on each database compare the systems with the expected results.")],
  [L("Stesso inizio", "Same start"), L("Ogni giro riparte da una copia dei dati, in un ordine diverso, dopo un riscaldamento. Un CMS alla volta.", "Each round starts from a copy of the data, in a different order, after a warm-up. One system at a time.")],
  [L("Stesso Node", "Same Node"), L(`Versione ${lite.node.slice(1)}, in modalità produzione. Directus 12 richiede la 26.`, `Version ${lite.node.slice(1)}, in production mode. Directus 12 requires 26.`)],
  [L("Niente extra", "No extra work"), L("Per tutti: nessuna cache delle risposte, revisione, bozza, registro attività o riga di log a richiesta.", "No cached answers, revisions, drafts, activity log or line per request.")],
  ["Directus", L("Senza il limitatore che risponde 503 quando il server è carico: i rifiuti conterebbero come risposte.", "Without the limiter that answers 503 when the server is busy: refusals would count as answers.")],
  ["PostgreSQL", L(`${post.database}, un database per ogni CMS. shared_buffers 1 GB, effective_cache_size 8 GB, random_page_cost 1.1; ogni scrittura è confermata su disco.`, `${post.database}, one database for each CMS. shared_buffers 1 GB, effective_cache_size 8 GB, random_page_cost 1.1; every write is confirmed on disk.`)],
])}<h3 class="cap">${L("Per rifarlo", "To repeat it")}</h3><pre>git clone https://github.com/K127Studio/StingRay
node benchmarks/run.mjs install && node benchmarks/run.mjs seed 10000
node benchmarks/run.mjs check && node benchmarks/run.mjs measure 3</pre>`)}

${both.map(([db, r]) => page(L("Tabelle", "Tables"), L(`${db}, tutti i numeri`, `${db}, all the numbers`), L("In evidenza il migliore di ogni riga.", "The best of each row is highlighted."), table(L("Richieste al secondo, 16 insieme", "Requests per second, 16 at a time"), r, "rps", rate) + table(L("Millisecondi, una richiesta alla volta (mediana)", "Milliseconds, one request at a time (median)"), r, "ms", ms, true) + table(L("Millisecondi, 16 insieme (95 richieste su 100 entro questo tempo)", "Milliseconds, 16 at a time (95 requests out of 100 within this time)"), r, "p95", (x) => n(x, x < 10 ? 1 : 0), true))).join("\n")}
</body></html>`;

const file = process.argv[3] ?? `${HERE}stingray-benchmark-2027-10000${L("", "-en")}.pdf`;
console.log(print(html, file), "; leads:", heroes.map((x) => x.toFixed(1)).join(" "), "; not first:", lost.join(", ") || "never", "; slower alone:", slower.join(", ") || "never");
