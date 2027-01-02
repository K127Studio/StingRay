import { fork, type ChildProcess } from "node:child_process";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import type { Question } from "./reader.js";

/** The processes that read a SQLite file beside the server: see reader.ts. Started when the first slow question comes. */
export interface Readers {
  /** `ms`: how long the database took, without the wait for a free reader. */
  ask<T>(question: Question): Promise<{ value: T; ms: number }>;
  close(): Promise<void>;
}

/** No reader could be started here: the question is to be asked in the server. */
export class NoReaders extends Error {}
export class QueryTimeout extends Error {
  readonly code = "QUERY_TIMEOUT";
}

const MOST = Math.min(4, Math.max(1, availableParallelism() >> 1));
/** One that has nothing to do for this long gives its memory back. */
const IDLE_MS = 5 * 60_000;
const PROGRAM = fileURLToPath(new URL(`./reader${import.meta.url.endsWith(".ts") ? ".ts" : ".js"}`, import.meta.url));

interface Job {
  question: Question;
  resolve(answer: { value: any; ms: number }): void;
  reject(error: Error): void;
}
interface Reader {
  child: ChildProcess;
  ready: boolean;
  job: Job | null;
  timer?: NodeJS.Timeout;
  timedOut: boolean;
}

/** `limitMs`: a question that takes longer is stopped; 0 for no limit. */
export function openReaders(file: string, { limitMs }: { limitMs: number }): Readers {
  const readers = new Set<Reader>();
  const queue: Job[] = [];
  let broken: Error | null = null;
  let closed = false;

  function start() {
    // Not the variables of the server: its secrets are of no use in there.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(path|systemroot|windir|temp|tmp|tmpdir|home|lang|lc_\w+|ld_library_path)$/i.test(name)));
    const child = fork(PROGRAM, [file], { execArgv: ["--no-warnings"], env, serialization: "advanced", stdio: ["ignore", "ignore", "inherit", "ipc"], windowsHide: true });
    const reader: Reader = { child, ready: false, job: null, timedOut: false };
    readers.add(reader);
    child.on("message", (message: any) => {
      if (message.ready) reader.ready = true;
      else {
        const job = reader.job!;
        rest(reader);
        if (message.error) job.reject(Object.assign(new Error(message.error.message), message.error));
        else job.resolve(message);
      }
      next();
    });
    let gone = false;
    const end = (error?: Error) => {
      if (gone) return;
      gone = true;
      clearTimeout(reader.timer);
      readers.delete(reader);
      if (!reader.ready && !closed) broken = error ?? new Error("it stopped at once");
      reader.job?.reject(reader.timedOut ? new QueryTimeout(`The query took more than ${limitMs / 1000} seconds and was stopped`) : (error ?? new Error("The process that was reading the database stopped")));
      if (broken) {
        console.warn("[stingray] slow queries stay in the server, no process could be started for them:", broken.message);
        for (const job of queue.splice(0)) job.reject(new NoReaders());
      } else next();
    };
    child.on("error", end);
    child.on("exit", () => end());
  }

  /** Without work it does not keep the server alive. */
  function rest(reader: Reader) {
    clearTimeout(reader.timer);
    reader.job = null;
    reader.child.unref();
    reader.child.channel?.unref();
    reader.timer = setTimeout(() => reader.child.kill("SIGKILL"), IDLE_MS).unref();
  }

  function next() {
    for (const reader of readers) {
      if (!queue.length) return;
      if (!reader.ready || reader.job || reader.timedOut) continue;
      const job = (reader.job = queue.shift()!);
      clearTimeout(reader.timer);
      reader.child.ref();
      reader.child.channel?.ref();
      if (limitMs)
        reader.timer = setTimeout(() => {
          reader.timedOut = true;
          reader.child.kill("SIGKILL");
        }, limitMs);
      reader.child.send(job.question);
    }
    const starting = [...readers].filter((r) => !r.ready).length;
    if (queue.length > starting && readers.size < MOST && !closed) start();
  }

  return {
    ask: (question) =>
      new Promise((resolve, reject) => {
        if (broken || closed) return reject(new NoReaders());
        queue.push({ question, resolve, reject });
        next();
      }),
    async close() {
      closed = true;
      for (const job of queue.splice(0)) job.reject(new NoReaders());
      // Waited for, so it keeps the server alive until it is gone.
      await Promise.all([...readers].map(({ child }) => new Promise<void>((done) => (child.ref(), child.once("exit", () => done()), child.kill("SIGKILL")))));
    },
  };
}
