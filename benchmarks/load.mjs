// Sends requests for a while over kept-alive connections, each as soon as the one before is answered. Times every one.
import { Agent, request } from "node:http";

let input = "";
for await (const part of process.stdin) input += part;
const { url, connections, seconds, requests, patience = 300, atLeast = 1 } = JSON.parse(input);
const { hostname, port } = new URL(url);
const agent = new Agent({ keepAlive: true, maxSockets: connections });
const times = [];
let next = 0;
let failed = 0;
let late = 0;
let reconnects = 0;
let example = "";

const send = ({ method, path, headers, body }, from = performance.now()) =>
  new Promise((done) => {
    const fail = (why) => ((failed++, (example ||= why)), done());
    const req = request({ hostname, port, agent, method, path, headers: body ? { ...headers, "content-length": Buffer.byteLength(body) } : headers }, (res) => {
      let start = "";
      res.on("data", (d) => res.statusCode >= 300 && (start += d));
      res.on("end", () => (res.statusCode >= 300 ? fail(`${res.statusCode} ${start.slice(0, 200)}`) : (times.push(performance.now() - from), done())));
    });
    req.setTimeout(patience * 1000, () => (late++, req.destroy(new Error("late"))));
    req.on("error", (e) => {
      // The server closed a waiting connection just as it was used again: every client asks once more, and the time goes on.
      if (!req.reusedSocket || e.code !== "ECONNRESET") return fail(e.message);
      reconnects++;
      send({ method, path, headers, body }, from).then(done);
    });
    req.end(body);
  });

const from = performance.now();
const end = from + seconds * 1000;
await Promise.all(Array.from({ length: connections }, async () => {
  do await send(requests[next++ % requests.length]);
  while ((performance.now() < end || next < atLeast) && !late && failed < 20);
}));
const elapsed = (performance.now() - from) / 1000;
times.sort((a, b) => a - b);
const at = (share) => times[Math.min(times.length - 1, Math.floor(times.length * share))] ?? 0;
console.log(JSON.stringify({ count: times.length, failed, late, reconnects, example, rps: times.length / elapsed, p50: at(0.5), p95: at(0.95) }));
agent.destroy();
