import { Hono, type Context } from "hono";
import { randomBytes } from "node:crypto";
import { PANEL, PANEL_API, publicLink } from "../config.js";
import { acceptInvite, inviteInfo } from "../core/invites.js";
import { checkCredentials, issueSession, logout, markLogin, refresh, findOAuthUser, requestPasswordReset, resetPassword } from "../core/auth.js";
import { audit } from "../core/audit.js";
import { sendEmail } from "../core/email/send.js";
import { canSendEmail } from "../core/email/store.js";
import * as twoFactor from "../core/twofactor.js";
import { loadAppearance } from "../core/appearance.js";
import { getOne, database } from "../lib/db/index.js";
import { panelOf } from "../core/permissions.js";
import { openSecret } from "../core/settingsecrets.js";
import { getSetting } from "../core/system.js";
import { HttpError } from "../core/types.js";
import { auditMeta, body, clientIp, type AppEnv } from "./env.js";
import { assertAllowed, clear, hit, RULES, unhit } from "../core/bruteforce.js";

const ipOf = (c: Context) => clientIp(c) ?? "unknown";

interface OAuthProvider {
  clientId: string;
  clientSecret: string;
  authorizeUrl: string;
  tokenUrl: string;
  userInfoUrl: string;
  scope?: string;
  enabled?: boolean;
}

/** Presets for common providers: only id and secret to fill in. */
export const OAUTH_PRESETS: Record<string, Partial<OAuthProvider>> = {
  github: { authorizeUrl: "https://github.com/login/oauth/authorize", tokenUrl: "https://github.com/login/oauth/access_token", userInfoUrl: "https://api.github.com/user", scope: "read:user user:email" },
  google: { authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth", tokenUrl: "https://oauth2.googleapis.com/token", userInfoUrl: "https://openidconnect.googleapis.com/v1/userinfo", scope: "openid email profile" },
};

const states = new Map<string, { provider: string; expires: number }>();

function provider(name: string): OAuthProvider {
  const p = getSetting("auth").oauthProviders?.[name] as OAuthProvider | undefined;
  if (!p || p.enabled === false || !p.clientId) throw new HttpError(404, `OAuth provider "${name}" is not configured`);
  return { ...OAUTH_PRESETS[name], ...p, clientSecret: openSecret(p.clientSecret) } as OAuthProvider;
}

const callbackUrl = (name: string) => publicLink(`${PANEL_API}/auth/oauth/${name}/callback`);

/** Reset and invitation tokens: an address that keeps sending wrong ones is stopped. */
async function tokenGuarded<T>(c: Context, run: () => T | Promise<T>): Promise<T> {
  const limit: [string, typeof RULES.tokenPerIp] = [`token:${ipOf(c)}`, RULES.tokenPerIp];
  assertAllowed(limit);
  hit(limit);
  try {
    const result = await run();
    unhit(limit);
    return result;
  } catch (error) {
    if (!(error instanceof HttpError && error.status === 400)) unhit(limit);
    throw error;
  }
}

export const authRoutes = new Hono<AppEnv>()
  .post("/login", async (c) => {
    const { email, password } = await body(c);
    const address = String(email ?? "").trim();
    const ip = ipOf(c);
    const account: [string, typeof RULES.loginPerAccount] = [`login:${ip}:${address.toLowerCase()}`, RULES.loginPerAccount];
    const sprayed: [string, typeof RULES.loginPerIp] = [`login:${ip}`, RULES.loginPerIp];
    // Checked before the password, so a locked account answers 429 even to the right password.
    assertAllowed(account, sprayed);
    // Counted before the check: many tries sent together cannot all find the count still low.
    hit(account, sprayed);
    let user;
    try {
      user = await checkCredentials(address, String(password ?? ""));
    } catch (error) {
      if (!(error instanceof HttpError)) unhit(account, sprayed);
      audit("LOGIN_FAILED", { email: address }, auditMeta(c, null));
      throw error;
    }
    clear(account[0]);
    unhit(sprayed);
    const meta = auditMeta(c, { id: user.id, email: user.email, role: user.role });
    const step = await twoFactor.gate(user, meta);
    if (step) {
      audit("LOGIN_2FA_REQUIRED", { enrol: step.enrol }, meta);
      return c.json(step);
    }
    await markLogin(user.id);
    audit("LOGIN_SUCCESS", {}, meta);
    return c.json(await issueSession(user));
  })

  /* ---------- two-factor: second sign-in step (challenge from /login or the OAuth callback) */
  .post("/2fa/start", async (c) => {
    const { challenge, method } = await body(c);
    return c.json(await twoFactor.startEnrolment(String(challenge ?? ""), method));
  })
  .post("/2fa/resend", async (c) => {
    const { challenge } = await body(c);
    return c.json(await twoFactor.resendCode(String(challenge ?? "")));
  })
  .post("/2fa/verify", async (c) => {
    const { challenge, code } = await body(c);
    const res = await twoFactor.verify(String(challenge ?? ""), String(code ?? ""), auditMeta(c, null));
    if (res.purpose === "setup") return c.json({ ok: true, recoveryCodes: res.recoveryCodes, status: await twoFactor.status(res.user.id) });
    await markLogin(res.user.id);
    audit("LOGIN_SUCCESS", { twoFactor: true }, auditMeta(c, { id: res.user.id, email: res.user.email, role: res.user.role }));
    return c.json({ ...await issueSession(res.user), recoveryCodes: res.recoveryCodes });
  })

  /* ---------- two-factor: the signed-in user's own settings */
  .get("/2fa", async (c) => c.json(await twoFactor.status(signedIn(c))))
  .post("/2fa/setup", async (c) => {
    const { method } = await body(c);
    const challenge = await twoFactor.beginSetup(signedIn(c));
    return c.json({ challenge, ...(await twoFactor.startEnrolment(challenge, method)) });
  })
  .post("/2fa/disable", async (c) => {
    const { code } = await body(c);
    return c.json(await twoFactor.disableOwn(signedIn(c), String(code ?? ""), auditMeta(c)));
  })
  .post("/2fa/recovery-codes", async (c) => c.json({ recoveryCodes: await twoFactor.regenerateRecoveryCodes(signedIn(c), auditMeta(c)) }))
  .post("/refresh", async (c) => {
    const { refreshToken } = await body(c);
    if (!refreshToken) throw new HttpError(400, "refreshToken required");
    return c.json(await refresh(refreshToken));
  })
  .post("/logout", async (c) => {
    const { refreshToken } = await body(c);
    if (refreshToken) await logout(refreshToken);
    audit("LOGOUT", {}, auditMeta(c));
    return c.json({ ok: true });
  })
  .get("/me", (c) => {
    const ctx = c.get("ctx");
    if (ctx.kind === "public") throw new HttpError(401, "Not signed in");
    return c.json({ kind: ctx.kind, role: ctx.role, user: ctx.user ?? null, apiKey: ctx.apiKey ? { id: ctx.apiKey.id, name: ctx.apiKey.name } : null, panel: ctx.kind === "user" ? panelOf(ctx) : null });
  })
  .post("/forgot-password", async (c) => {
    const { email } = await body(c);
    const ip = ipOf(c);
    const limits: [string, typeof RULES.resetPerIp][] = [
      [`reset:${ip}`, RULES.resetPerIp],
      [`reset:${String(email ?? "").trim().toLowerCase()}`, RULES.resetPerAccount],
    ];
    assertAllowed(...limits);
    hit(...limits);
    const token = await requestPasswordReset(String(email ?? ""));
    audit("PASSWORD_RESET_REQUESTED", { email }, auditMeta(c, null));
    if (token && canSendEmail()) {
      await sendEmail({
        to: String(email),
        subject: "Reset your Stingray password",
        body: `Use this token to reset your password (valid for one hour):\n\n${token}\n\nIf you did not ask for it, ignore this email.`,
      }).catch((error) => console.error("[stingray] password reset email failed:", error.message));
    } else if (token) {
      // Email not configured: the token goes to the server log only. Never to the response, or
      // anyone knowing an email could reset that account's password.
      console.log(`[stingray] password reset token for ${email}: ${token}`);
    }
    // Same answer whether the account exists or not.
    return c.json({ ok: true });
  })
  /* Invitations: who the link is for, then choosing the password. */
  .post("/invite", async (c) => c.json(await tokenGuarded(c, async () => inviteInfo((await body(c)).token))))
  .post("/accept-invite", async (c) => {
    const { token, password } = await body(c);
    return c.json(await tokenGuarded(c, () => acceptInvite(token, password)));
  })
  .post("/reset-password", async (c) => {
    const { token, password } = await body(c);
    await tokenGuarded(c, () => resetPassword(String(token ?? ""), String(password ?? "")));
    return c.json({ ok: true });
  })
  .get("/oauth/:provider", (c) => {
    const name = c.req.param("provider");
    const p = provider(name);
    const state = randomBytes(16).toString("hex");
    states.set(state, { provider: name, expires: Date.now() + 600_000 });
    const url = new URL(p.authorizeUrl);
    url.searchParams.set("client_id", p.clientId);
    url.searchParams.set("redirect_uri", callbackUrl(name));
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", p.scope ?? "");
    url.searchParams.set("state", state);
    return c.redirect(url.toString());
  })
  .get("/oauth/:provider/callback", async (c) => {
    const name = c.req.param("provider");
    const p = provider(name);
    const state = states.get(c.req.query("state") ?? "");
    states.delete(c.req.query("state") ?? "");
    if (!state || state.provider !== name || state.expires < Date.now()) throw new HttpError(400, "Invalid OAuth state");
    const tokenRes = await fetch(p.tokenUrl, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: c.req.query("code") ?? "",
        redirect_uri: callbackUrl(name),
        client_id: p.clientId,
        client_secret: p.clientSecret,
      }),
    });
    const tokenJson: any = await tokenRes.json().catch(() => ({}));
    if (!tokenJson.access_token) throw new HttpError(502, "OAuth token exchange failed");
    const info: any = await (await fetch(p.userInfoUrl, { headers: { authorization: `Bearer ${tokenJson.access_token}`, accept: "application/json", "user-agent": "Stingray" } })).json();
    // Only an email the provider vouches for may open an account. GitHub lists which ones are verified.
    let email: string | null = info.email && (info.email_verified === true || info.email_verified === "true") ? info.email : null;
    if (name === "github") {
      const emails: any[] = await (await fetch("https://api.github.com/user/emails", { headers: { authorization: `Bearer ${tokenJson.access_token}`, "user-agent": "Stingray" } })).json();
      email = (Array.isArray(emails) && emails.find((e) => e.primary && e.verified)?.email) || null;
    }
    const providerId = info.id ?? info.sub;
    if (!providerId) throw new HttpError(502, "The provider did not say who signed in");
    const user = await findOAuthUser(name, String(providerId), email);
    const meta = auditMeta(c, { id: user.id, email: user.email, role: user.role });
    const target = new URL(publicLink(`${PANEL}/`));
    const step = await twoFactor.gate(user, meta);
    if (step) {
      // The second step happens on the login page: only the challenge travels in the fragment, no tokens.
      audit("LOGIN_2FA_REQUIRED", { provider: name, enrol: step.enrol }, meta);
      target.hash = new URLSearchParams({ two_factor: JSON.stringify(step) }).toString();
      return c.redirect(target.toString());
    }
    audit("LOGIN_SUCCESS", { provider: name }, meta);
    const session = await issueSession(user);
    target.hash = new URLSearchParams({ access_token: session.accessToken, refresh_token: session.refreshToken }).toString();
    return c.redirect(target.toString());
  })
  // Public: the login page is styled with it before anyone signs in.
  .get("/appearance", (c) => c.json(loadAppearance()))
  .get("/providers", (c) => {
    const providers = getSetting("auth").oauthProviders ?? {};
    return c.json({ providers: Object.entries(providers).filter(([, p]: any) => p.enabled !== false && p.clientId).map(([n]) => n) });
  });

function signedIn(c: Context<AppEnv>) {
  const user = c.get("ctx").user;
  if (!user) throw new HttpError(401, "Sign in first");
  return user.id;
}

export const userExists = async (email: string) => !!await getOne(`SELECT 1 FROM _sr_users WHERE ${database.sql.sameText("email")}`, [email]);
