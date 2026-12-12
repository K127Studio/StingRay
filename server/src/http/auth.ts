import { Hono, type Context } from "hono";
import { randomBytes } from "node:crypto";
import { config } from "../config.js";
import { acceptInvite, inviteInfo } from "../core/invites.js";
import { checkCredentials, issueSession, logout, markLogin, refresh, register, requestPasswordReset, resetPassword, upsertOAuthUser } from "../core/auth.js";
import { audit } from "../core/audit.js";
import { sendEmail } from "../core/email/send.js";
import { canSendEmail } from "../core/email/store.js";
import * as twoFactor from "../core/twofactor.js";
import { loadAppearance } from "../core/appearance.js";
import { get } from "../core/db.js";
import { getSetting } from "../core/system.js";
import { HttpError } from "../core/types.js";
import { auditMeta, body, clientIp, type AppEnv } from "./env.js";
import { assertAllowed, clear, hit, RULES } from "../core/bruteforce.js";

const ipOf = (c: Context) => clientIp(c) ?? "unknown";

interface OAuthProvider {
  clientId: string;
  clientSecret: string;
  authorizeUrl: string;
  tokenUrl: string;
  userInfoUrl: string;
  scope?: string;
  /** Where the browser lands afterwards; tokens are appended in the fragment. */
  redirectUrl?: string;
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
  return { ...OAUTH_PRESETS[name], ...p } as OAuthProvider;
}

/** Reset and invitation tokens: an address that keeps sending wrong ones is stopped. */
async function tokenGuarded<T>(c: Context, run: () => T | Promise<T>): Promise<T> {
  const limit: [string, typeof RULES.tokenPerIp] = [`token:${ipOf(c)}`, RULES.tokenPerIp];
  assertAllowed(limit);
  try {
    return await run();
  } catch (error) {
    if (error instanceof HttpError && error.status === 400) hit(limit);
    throw error;
  }
}

export const authRoutes = new Hono<AppEnv>()
  .post("/register", async (c) => {
    if (!getSetting("auth").allowRegistration) throw new HttpError(403, "Registration is disabled");
    const ip = ipOf(c);
    assertAllowed([`register:${ip}`, RULES.registerPerIp]);
    hit([`register:${ip}`, RULES.registerPerIp]);
    const { email, password } = await body(c);
    const user = register(String(email ?? "").trim(), String(password ?? ""));
    return c.json(issueSession(user), 201);
  })
  .post("/login", async (c) => {
    const { email, password } = await body(c);
    const address = String(email ?? "").trim();
    const ip = ipOf(c);
    const account: [string, typeof RULES.loginPerAccount] = [`login:${ip}:${address.toLowerCase()}`, RULES.loginPerAccount];
    const sprayed: [string, typeof RULES.loginPerIp] = [`login:${ip}`, RULES.loginPerIp];
    // Checked before the password, so a locked account answers 429 even to the right password.
    assertAllowed(account, sprayed);
    let user;
    try {
      user = checkCredentials(address, String(password ?? ""));
    } catch (error) {
      hit(account, sprayed);
      audit("LOGIN_FAILED", { email: address }, auditMeta(c, null));
      throw error;
    }
    clear(account[0]);
    const meta = auditMeta(c, { id: user.id, email: user.email, role: user.role });
    const step = await twoFactor.gate(user, meta);
    if (step) {
      audit("LOGIN_2FA_REQUIRED", { enrol: step.enrol }, meta);
      return c.json(step);
    }
    markLogin(user.id);
    audit("LOGIN_SUCCESS", {}, meta);
    return c.json(issueSession(user));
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
    const res = twoFactor.verify(String(challenge ?? ""), String(code ?? ""), auditMeta(c, null));
    if (res.purpose === "setup") return c.json({ ok: true, recoveryCodes: res.recoveryCodes, status: twoFactor.status(res.user.id) });
    markLogin(res.user.id);
    audit("LOGIN_SUCCESS", { twoFactor: true }, auditMeta(c, { id: res.user.id, email: res.user.email, role: res.user.role }));
    return c.json({ ...issueSession(res.user), recoveryCodes: res.recoveryCodes });
  })

  /* ---------- two-factor: the signed-in user's own settings */
  .get("/2fa", (c) => c.json(twoFactor.status(signedIn(c))))
  .post("/2fa/setup", async (c) => {
    const { method } = await body(c);
    const challenge = twoFactor.beginSetup(signedIn(c));
    return c.json({ challenge, ...(await twoFactor.startEnrolment(challenge, method)) });
  })
  .post("/2fa/disable", async (c) => {
    const { code } = await body(c);
    return c.json(twoFactor.disableOwn(signedIn(c), String(code ?? ""), auditMeta(c)));
  })
  .post("/2fa/recovery-codes", (c) => c.json({ recoveryCodes: twoFactor.regenerateRecoveryCodes(signedIn(c), auditMeta(c)) }))
  .post("/refresh", async (c) => {
    const { refreshToken } = await body(c);
    if (!refreshToken) throw new HttpError(400, "refreshToken required");
    return c.json(refresh(refreshToken));
  })
  .post("/logout", async (c) => {
    const { refreshToken } = await body(c);
    if (refreshToken) logout(refreshToken);
    audit("LOGOUT", {}, auditMeta(c));
    return c.json({ ok: true });
  })
  .get("/me", (c) => {
    const ctx = c.get("ctx");
    if (ctx.kind === "public") throw new HttpError(401, "Not signed in");
    return c.json({ kind: ctx.kind, role: ctx.role, user: ctx.user ?? null, apiKey: ctx.apiKey ? { id: ctx.apiKey.id, name: ctx.apiKey.name } : null });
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
    const token = requestPasswordReset(String(email ?? ""));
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
    url.searchParams.set("redirect_uri", `${config.publicUrl}/auth/oauth/${name}/callback`);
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
        redirect_uri: `${config.publicUrl}/auth/oauth/${name}/callback`,
        client_id: p.clientId,
        client_secret: p.clientSecret,
      }),
    });
    const tokenJson: any = await tokenRes.json().catch(() => ({}));
    if (!tokenJson.access_token) throw new HttpError(502, "OAuth token exchange failed");
    const info: any = await (await fetch(p.userInfoUrl, { headers: { authorization: `Bearer ${tokenJson.access_token}`, accept: "application/json", "user-agent": "Stingray" } })).json();
    let email: string | undefined = info.email;
    if (!email && name === "github") {
      const emails: any[] = await (await fetch("https://api.github.com/user/emails", { headers: { authorization: `Bearer ${tokenJson.access_token}`, "user-agent": "Stingray" } })).json();
      email = emails.find((e) => e.primary && e.verified)?.email;
    }
    if (!email) throw new HttpError(400, "The provider did not return an email");
    const user = upsertOAuthUser(name, String(info.id ?? info.sub), email);
    const meta = auditMeta(c, { id: user.id, email: user.email, role: user.role });
    const target = new URL(p.redirectUrl || `${config.publicUrl}/admin/`);
    const step = await twoFactor.gate(user, meta);
    if (step) {
      // The second step happens on the login page: only the challenge travels in the fragment, no tokens.
      audit("LOGIN_2FA_REQUIRED", { provider: name, enrol: step.enrol }, meta);
      target.hash = new URLSearchParams({ two_factor: JSON.stringify(step) }).toString();
      return c.redirect(target.toString());
    }
    audit("LOGIN_SUCCESS", { provider: name }, meta);
    const session = issueSession(user);
    target.hash = new URLSearchParams({ access_token: session.accessToken, refresh_token: session.refreshToken }).toString();
    return c.redirect(target.toString());
  })
  // Public: the login page is styled with it before anyone signs in.
  .get("/appearance", (c) => c.json(loadAppearance()))
  .get("/providers", (c) => {
    const providers = getSetting("auth").oauthProviders ?? {};
    return c.json({ providers: Object.entries(providers).filter(([, p]: any) => p.enabled !== false && p.clientId).map(([n]) => n), registration: !!getSetting("auth").allowRegistration });
  });

function signedIn(c: Context<AppEnv>) {
  const user = c.get("ctx").user;
  if (!user) throw new HttpError(401, "Sign in first");
  return user.id;
}

export const userExists = (email: string) => !!get(`SELECT 1 FROM _sr_users WHERE email = ?`, [email]);
