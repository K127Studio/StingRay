import { existsSync, renameSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { config } from "../config.js";
import { currentDatabase, switchTo, using, type Database } from "../lib/db/index.js";
import { fixedByEnvironment, openLocal, saveChoice } from "../lib/db/open.js";
import { openPostgres } from "../lib/db/postgres.js";
import { openSqlite } from "../lib/db/sqlite.js";
import { reloadDatabase } from "./backup.js";
import { cache } from "./cache.js";
import { copyDatabase, type CopyReport } from "./copy.js";
import { postgresSettings } from "./database.js";
import { drain, pause, resume } from "./lifecycle.js";
import { HttpError } from "./types.js";

/**
 * From the SQLite file to the PostgreSQL of the settings, and back, while the server runs. Meanwhile everything can
 * be read and nothing written. The database left behind stays as it was.
 */
export interface SwitchRequest {
  to: "postgres" | "sqlite";
  /** "copy": the data goes along. "keep": the other database already has its own. */
  data: "copy" | "keep";
  /** A Stingray already in that PostgreSQL makes room for the copy. */
  replace?: boolean;
}
export interface SwitchStatus {
  state: "idle" | "working" | "done" | "failed";
  to?: SwitchRequest["to"];
  step?: string;
  rows?: number;
  error?: string;
  report?: CopyReport;
}

let status: SwitchStatus = { state: "idle" };
export const switchStatus = () => status;

/** Closes the database left behind by the last change. */
let leaving: (() => Promise<void>) | null = null;

const localFile = () => resolve(config.dbPath);
export const localFileExists = () => !fixedByEnvironment && existsSync(localFile());

const inUse = async (db: Database) => (await db.tableExists("_sr_models")) && !!(await db.getOne(`SELECT 1 FROM _sr_users`));

/** Refuses at once what cannot work; the copy itself goes on after the answer. */
export async function startSwitch(input: SwitchRequest) {
  const live = currentDatabase();
  if (!["postgres", "sqlite"].includes(input?.to) || !["copy", "keep"].includes(input?.data)) throw new HttpError(400, "Say where to go (to: postgres or sqlite) and with which data (data: copy or keep)");
  if (fixedByEnvironment) throw new HttpError(409, "The database is set by STINGRAY_DB: change it there");
  if (status.state === "working") throw new HttpError(409, "The database is already being changed");
  if (live.kind === input.to) throw new HttpError(409, "This database is already in use");
  if (input.to === "postgres" && !process.env.JWT_SECRET && !process.env.SETTINGS_ENCRYPTION_KEY) throw new HttpError(409, "Set JWT_SECRET first: without it the password of the database could not be read again at the next start");

  status = { state: "working", to: input.to, step: "Connecting" };
  try {
    if (input.to === "postgres") {
      const target = await openTarget();
      try {
        const there = await inUse(target);
        if (input.data === "keep" && !there) throw new HttpError(409, "There is no Stingray in that database yet: copy the data");
        if (input.data === "copy" && there && !input.replace) throw new HttpError(409, "That database already holds a Stingray. Use its data, replace it, or choose another schema", { occupied: true });
      } finally {
        await target.close();
      }
    } else if (input.data === "keep" && !localFileExists()) throw new HttpError(409, `${config.dbPath} does not exist: copy the data`);
  } catch (error) {
    status = { state: "idle" };
    throw error;
  }
  void work(input).then(
    (report) => (status = { state: "done", to: input.to, report }),
    (error) => {
      console.error("[stingray] changing the database:", error);
      status = { state: "failed", to: input.to, error: (error as Error).message };
    },
  );
  return status;
}

async function openTarget() {
  try {
    // A copy may take longer than a query is allowed to.
    return await openPostgres({ ...postgresSettings(), statement_timeout: undefined });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, `Connection failed: ${(error as Error).message || (error as any).code}`);
  }
}

async function work(input: SwitchRequest): Promise<CopyReport | undefined> {
  const live = currentDatabase();
  const step = (text: string, rows?: number) => (status = { state: "working", to: input.to, step: text, rows });
  let next: Database | undefined;
  let report: CopyReport | undefined;
  const fresh = `${localFile()}.new`;
  const removeFresh = () => ["", "-wal", "-shm"].forEach((end) => rmSync(fresh + end, { force: true }));
  step("Waiting for the writes in progress");
  try {
    await pause();
    await leaving?.();
    await Promise.race([drain(), new Promise((_, no) => setTimeout(() => no(new Error("Some background work did not end: try again later")), 60_000).unref())]);

    if (input.data === "copy") {
      let rows = 0;
      let table = "";
      let before = 0;
      const progress = (name: string, copied: number) => {
        if (name !== table) [table, before] = [name, 0];
        rows += copied - before;
        before = copied;
        step(`Copying ${name}`, rows);
      };
      if (input.to === "postgres") {
        // The file has one writer; a second connection only reads, so the panel goes on answering.
        const source = openSqlite(localFile(), { readOnly: true });
        const target = await openTarget();
        try {
          report = await copyDatabase(source, target, { replace: input.replace ? new Set() : undefined, progress });
        } finally {
          await source.close();
          await target.close();
        }
      } else {
        removeFresh();
        const target = openSqlite(fresh);
        try {
          report = await copyDatabase(live, target, { progress });
        } finally {
          await target.close();
        }
        if (existsSync(localFile())) {
          // Opened and closed: what is still in its journal goes into the file.
          await openLocal().close();
          const aside = `${localFile()}.before-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}`;
          renameSync(localFile(), aside);
          report.notes.push(`The SQLite file that was there is now ${aside}`);
        }
        renameSync(fresh, localFile());
      }
    }

    step("Preparing search and indexes", report?.rows);
    next = input.to === "postgres" ? await openPostgres(postgresSettings()) : openLocal();
    try {
      await using(next, reloadDatabase);
    } catch (error) {
      await reloadDatabase();
      throw error;
    }
    saveChoice(input.to === "postgres" ? postgresSettings() : null);
    switchTo(next);
    cache.clear();
    next = undefined;
    // Requests that began on the old one finish there.
    const close = async () => {
      if (leaving !== close) return;
      leaving = null;
      await live.close().catch(() => {});
    };
    leaving = close;
    setTimeout(close, 10_000).unref();
    console.log(`[stingray] the database is now ${await currentDatabase().version()}`);
    return report;
  } finally {
    await next?.close().catch(() => {});
    if (input.to === "sqlite") removeFresh();
    resume();
  }
}
