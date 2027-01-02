import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { PoolConfig } from "pg";
import { config } from "../../config.js";
import { decryptSecret, encryptSecret } from "../../core/secret.js";
import { d1Over, openD1 } from "./d1.js";
import { openPostgres } from "./postgres.js";
import { openSqlite } from "./sqlite.js";
import type { Database } from "./types.js";

/**
 * Which database this server works with, in this order:
 *   1. STINGRAY_DB=postgres://user:password@host:5432/name?schema=cms
 *      STINGRAY_DB=d1+http://d1.stingray, for a Cloudflare D1 (see d1.ts)
 *   2. the one chosen in Settings, in data/database.json: inside a database it could not be found
 *   3. the SQLite file of STINGRAY_DB, or data/stingray.db
 */
export type PostgresSettings = PoolConfig & { schema?: string };

const isD1 = /^d1\+(https?:\/\/.+)$/.exec(config.dbPath);
const isAddress = (value: string) => /^postgres(ql)?:\/\//.test(value) || isD1 !== null;
/** Set from outside: the panel cannot change it. */
export const fixedByEnvironment = isAddress(config.dbPath);

const choiceFile = () => resolve(config.dataDir, "database.json");

export function saveChoice(settings: PostgresSettings | null) {
  if (!settings) return rmSync(choiceFile(), { force: true });
  // The password is in there: sealed like the other secrets, and readable by this user only.
  writeFileSync(choiceFile(), JSON.stringify({ driver: "postgres", connection: encryptSecret(JSON.stringify(settings)) }, null, 2), { mode: 0o600 });
}

function savedChoice(): PostgresSettings | null {
  if (!existsSync(choiceFile())) return null;
  const connection = decryptSecret(JSON.parse(readFileSync(choiceFile(), "utf8")).connection);
  if (!connection) throw new Error("its password cannot be read: JWT_SECRET or SETTINGS_ENCRYPTION_KEY is not the one it was saved with");
  return JSON.parse(connection);
}

function fromAddress(address: string): PostgresSettings {
  const url = new URL(address);
  const schema = url.searchParams.get("schema") || "public";
  url.searchParams.delete("schema");
  return { connectionString: url.href, schema };
}

export const openLocal = () => openSqlite(config.dbPath, { cacheMb: config.dbCacheMb, limitMs: config.dbTimeoutMs });

export async function openConfigured(): Promise<Database> {
  if (isD1) {
    try {
      return await openD1({
        client: d1Over(isD1[1], process.env.STINGRAY_D1_TOKEN || undefined),
        file: resolve(config.dataDir, "d1-copy.db"),
        cacheMb: config.dbCacheMb,
        limitMs: config.dbTimeoutMs,
        lost(error) {
          console.error(`[stingray] stopping, the next start reads D1 again: ${error.message}`);
          setTimeout(() => process.exit(1), 200);
        },
      });
    } catch (error) {
      throw new Error(`D1 of STINGRAY_DB: ${(error as Error).message}`);
    }
  }
  if (fixedByEnvironment) {
    try {
      return await openPostgres(fromAddress(config.dbPath));
    } catch (error) {
      throw new Error(`PostgreSQL of STINGRAY_DB: ${(error as Error).message || (error as any).code}`);
    }
  }
  try {
    const chosen = savedChoice();
    if (chosen) return await openPostgres(chosen);
  } catch (error) {
    // Never the old file in its place: what is written there would be missing from the real one.
    throw new Error(`the PostgreSQL chosen in Settings (${join(config.dataDir, "database.json")}): ${(error as Error).message || (error as any).code}. Without that file the server uses ${config.dbPath} again`);
  }
  return openLocal();
}
