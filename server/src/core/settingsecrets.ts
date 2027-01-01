import { applySecret, decryptSecret, encryptSecret, isEncrypted, secretState, type SecretState } from "./secret.js";
import { getSetting, setSetting } from "./system.js";
import { HttpError } from "./types.js";

/**
 * Secrets inside the plain settings: the S3/R2 key, OAuth client secrets, the external database
 * password. Stored encrypted (secret.ts) and never sent to the browser, which only learns whether
 * one is stored. Email, log storage and apps have their own stores with the same rule.
 */

/** The plain value; also reads one saved in clear by an older version. */
export const openSecret = (stored: string | undefined): string => (isEncrypted(stored) ? (decryptSecret(stored) ?? "") : (stored ?? ""));
export const sealSecret = (plain: string | undefined): string => (!plain || isEncrypted(plain) ? (plain ?? "") : encryptSecret(plain));

/** A new value replaces the stored secret, null removes it, empty or missing keeps it. */
const nextSecret = (current: string | undefined, input: unknown) => {
  if (input === null) return "";
  if (typeof input !== "string" || !input.trim()) return current ?? "";
  // Never store what looks like our own format: it did not come from this server.
  if (isEncrypted(input)) throw new HttpError(400, "Enter the secret itself");
  return applySecret(current, { action: "replace", value: input });
};

/** Settings as the panel sees them: secrets emptied, with their state next to them. */
export function publicStorage() {
  const s = getSetting("storage");
  return { ...s, s3: { ...s.s3, secretAccessKey: "" }, secret: secretState(s.s3?.secretAccessKey) };
}

export function publicAuth(): { oauthProviders: Record<string, any> } {
  const providers: Record<string, any> = getSetting("auth")?.oauthProviders ?? {};
  return {
    oauthProviders: Object.fromEntries(
      Object.entries(providers).map(([name, { redirectUrl, ...p }]) => [name, { ...p, clientSecret: "", secret: secretState(p.clientSecret) satisfies SecretState }]),
    ),
  };
}

export async function saveStorage(input: any) {
  const current = getSetting("storage");
  const driver = input?.driver ?? current.driver;
  if (!["local", "s3", "r2"].includes(driver)) throw new HttpError(400, `Unknown storage driver '${driver}'`);
  await setSetting("storage", { driver, s3: { ...current.s3, ...(input?.s3 ?? {}), secretAccessKey: nextSecret(current.s3?.secretAccessKey, input?.s3?.secretAccessKey) } });
}

export async function saveAuth(input: any) {
  const current: Record<string, any> = getSetting("auth")?.oauthProviders ?? {};
  const providers = Object.entries((input?.oauthProviders ?? {}) as Record<string, any>).map(([name, { secret, redirectUrl, ...p }]) => {
    if (!/^[a-z0-9_-]+$/.test(name)) throw new HttpError(400, `Invalid provider name: ${name}`);
    return [name, { ...p, clientSecret: nextSecret(current[name]?.clientSecret, p.clientSecret) }];
  });
  await setSetting("auth", { oauthProviders: Object.fromEntries(providers) });
}

/**
 * Encrypts what an older version saved in clear: at start, and after restoring an old backup.
 * Skipped without a lasting key, where the values would become unreadable at the next start.
 */
export async function sealStoredSecrets() {
  if (!process.env.JWT_SECRET && !process.env.SETTINGS_ENCRYPTION_KEY) return;
  const clear = (v: unknown) => typeof v === "string" && v !== "" && !isEncrypted(v);
  const done: string[] = [];
  const storage = getSetting("storage");
  if (clear(storage?.s3?.secretAccessKey)) {
    await setSetting("storage", { ...storage, s3: { ...storage.s3, secretAccessKey: sealSecret(storage.s3.secretAccessKey) } });
    done.push("storage key");
  }
  const auth = getSetting("auth");
  if (Object.values((auth?.oauthProviders ?? {}) as Record<string, any>).some((p) => clear(p?.clientSecret))) {
    await setSetting("auth", { ...auth, oauthProviders: Object.fromEntries(Object.entries(auth.oauthProviders as Record<string, any>).map(([n, p]) => [n, { ...p, clientSecret: sealSecret(p.clientSecret) }])) });
    done.push("OAuth client secrets");
  }
  const database = getSetting("database");
  if (clear(database?.password) || clear(database?.url)) {
    await setSetting("database", { ...database, password: sealSecret(database.password), url: sealSecret(database.url) });
    done.push("external database password");
  }
  if (done.length) console.log(`[stingray] encrypted in the settings: ${done.join(", ")}. Backups made before this still hold them in clear.`);
}
