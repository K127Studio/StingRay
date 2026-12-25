type Env = Record<string, string | undefined>;

export const MIN_SECRET_LENGTH = 32;
const PLACEHOLDER = /change-?me/i;
const LOCAL_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|.+\.(localhost|local|test))$/i;

function isLocal(url: string | undefined) {
  if (!url) return true;
  try {
    return LOCAL_HOST.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * Settings the server must not run with. JWT_SECRET signs every session: with a missing, short or
 * published value anyone could sign an admin token. In production that stops the start; on a
 * developer's machine it is a warning, unless PUBLIC_URL says the server is public.
 */
export function checkEnv(env: Env): { errors: string[]; warnings: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const production = env.NODE_ENV === "production" || env.STINGRAY_ENV === "production";
  const secret = env.JWT_SECRET;
  const how = `Generate one with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`;

  if (!secret) {
    if (production) errors.push(`JWT_SECRET is not set. ${how}`);
    else warnings.push("JWT_SECRET not set: tokens will not survive a restart.");
  } else if (PLACEHOLDER.test(secret)) {
    if (production || !isLocal(env.PUBLIC_URL)) errors.push(`JWT_SECRET is still the example value: anyone could sign an admin token. ${how}`);
    else warnings.push("JWT_SECRET is the example value: change it before going online.");
  } else if (secret.length < MIN_SECRET_LENGTH) {
    const text = `JWT_SECRET is too short (${secret.length} characters, at least ${MIN_SECRET_LENGTH}).`;
    if (production) errors.push(`${text} ${how}`);
    else warnings.push(text);
  }

  if (env.ADMIN_PASSWORD && PLACEHOLDER.test(env.ADMIN_PASSWORD)) {
    if (production) errors.push("ADMIN_PASSWORD is still the example value: choose your own, or remove it once the admin exists.");
    else warnings.push("ADMIN_PASSWORD is the example value: change it before going online.");
  }
  if (env.STINGRAY_TRUST_PROXY && !/^([0-9]|10|true|false)$/.test(env.STINGRAY_TRUST_PROXY))
    errors.push("STINGRAY_TRUST_PROXY must be the number of proxies in front of the server (0 to 10).");
  if (production && !env.PUBLIC_URL) warnings.push("PUBLIC_URL is not set: links in emails and OAuth callbacks will point to localhost.");
  return { errors, warnings };
}
