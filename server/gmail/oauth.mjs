import { createHash } from 'node:crypto';
import { randomToken } from '../crypto.mjs';
import { HttpError } from '../http.mjs';

/**
 * Google OAuth for the connected Gmail accounts.
 *
 * Each account is connected once from the dashboard: consent screen (PKCE +
 * state), code exchange, and the refresh token is sealed into secrets.sqlite.
 * Agents never see a Google token; the server mints short-lived access tokens
 * from the refresh token when it calls Gmail for them.
 *
 * One scope, gmail.modify: read, compose, send, labels, trash (no permanent
 * delete). Narrower per-agent limits are our own API-key scopes.
 */
export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.modify';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const PROFILE_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/profile';
const PENDING_TTL_MS = 10 * 60 * 1000;

/** Thrown when Google no longer accepts an account's refresh token. */
export class ReauthRequired extends HttpError {
  constructor(email, reason) {
    super(409, `Gmail account ${email} must be reconnected in the dashboard (${reason})`);
    this.email = email;
  }
}

/**
 * @param {{
 *   client?: { clientId: string, clientSecret: string },
 *   redirectUri: string,
 *   secrets: ReturnType<typeof import('../secrets.mjs').createSecretStore>,
 *   sealer: ReturnType<typeof import('../crypto.mjs').createSealer>,
 *   fetch?: typeof fetch,
 *   now?: () => number,
 * }} deps
 */
export function createOAuth({ client, redirectUri, secrets, sealer, fetch: fetchImpl = fetch, now = Date.now }) {
  /** state -> { verifier, loginHint, at }. In memory: a restart just means pressing Connect again. */
  const pending = new Map();
  /** email -> { token, expiresAt } */
  const accessTokens = new Map();

  const requireClient = () => {
    if (!client) throw new HttpError(503, 'Google OAuth client not configured: see docs/GMAIL_SETUP.md');
    return client;
  };

  async function tokenRequest(params) {
    const { clientId, clientSecret } = requireClient();
    const res = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, ...params }).toString(),
    });
    const body = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, body };
  }

  return {
    configured: () => Boolean(client),
    redirectUri,

    /** URL of Google's consent screen for one more account. */
    start({ loginHint } = {}) {
      const { clientId } = requireClient();
      for (const [s, p] of pending) if (now() - p.at > PENDING_TTL_MS) pending.delete(s);
      const state = randomToken(24);
      const verifier = randomToken(48);
      pending.set(state, { verifier, loginHint, at: now() });
      const params = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: GMAIL_SCOPE,
        access_type: 'offline', // we need a refresh token
        prompt: 'consent', // and Google only returns one on consent
        include_granted_scopes: 'false',
        state,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'),
        code_challenge_method: 'S256',
      });
      if (loginHint) params.set('login_hint', loginHint);
      return `${AUTH_URL}?${params}`;
    },

    /** Google redirected back with ?code&state. Stores the account; returns its email. */
    async finish({ code, state, error }) {
      if (error) throw new HttpError(400, `Google returned "${error}"`);
      const p = state ? pending.get(state) : undefined;
      if (!p || now() - p.at > PENDING_TTL_MS) throw new HttpError(400, 'unknown or expired sign-in attempt; press Connect again');
      pending.delete(state); // single use
      const tok = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: p.verifier });
      if (!tok.ok) throw new HttpError(502, `token exchange failed: ${tok.body.error_description ?? tok.body.error ?? tok.status}`);
      if (!String(tok.body.scope ?? '').includes(GMAIL_SCOPE)) {
        throw new HttpError(400, 'Gmail access was not granted; tick the Gmail permission on the consent screen');
      }
      const profileRes = await fetchImpl(PROFILE_URL, { headers: { authorization: `Bearer ${tok.body.access_token}` } });
      if (!profileRes.ok) throw new HttpError(502, `could not read the Gmail profile (${profileRes.status})`);
      const profile = await profileRes.json();
      const email = String(profile.emailAddress).toLowerCase();

      let refreshToken = tok.body.refresh_token;
      if (!refreshToken) {
        // Google omits it when consent was already given; keep the stored one if any.
        const existing = secrets.accounts.get(email);
        if (!existing?.refreshToken) throw new HttpError(502, 'Google returned no refresh token; remove the app at myaccount.google.com/permissions and connect again');
        refreshToken = sealer.open(existing.refreshToken);
      }
      secrets.accounts.save({ email, refreshToken: sealer.seal(refreshToken), scope: tok.body.scope, historyId: profile.historyId });
      accessTokens.set(email, { token: tok.body.access_token, expiresAt: now() + (tok.body.expires_in ?? 3600) * 1000 });
      return email;
    },

    /** A valid access token for the account, refreshed when within a minute of expiry or when forced. */
    async accessToken(email, { force = false } = {}) {
      const cached = accessTokens.get(email);
      if (!force && cached && cached.expiresAt - now() > 60_000) return cached.token;
      const account = secrets.accounts.get(email);
      if (!account) throw new HttpError(404, `Gmail account ${email} is not connected`);
      if (account.status === 'needs_reauth') throw new ReauthRequired(email, account.lastError ?? 'token expired or revoked');
      const tok = await tokenRequest({ grant_type: 'refresh_token', refresh_token: sealer.open(account.refreshToken) });
      if (!tok.ok) {
        if (tok.body.error === 'invalid_grant') {
          // Revoked, password changed, or the 7-day expiry of a consent screen left in "Testing".
          secrets.accounts.setStatus(email, 'needs_reauth', tok.body.error_description ?? 'invalid_grant');
          accessTokens.delete(email);
          throw new ReauthRequired(email, tok.body.error_description ?? 'invalid_grant');
        }
        throw new HttpError(502, `token refresh failed for ${email}: ${tok.body.error ?? tok.status}`);
      }
      accessTokens.set(email, { token: tok.body.access_token, expiresAt: now() + (tok.body.expires_in ?? 3600) * 1000 });
      return tok.body.access_token;
    },

    /** Revoke at Google (best effort) and forget the account. */
    async disconnect(email) {
      const account = secrets.accounts.get(email);
      if (!account) throw new HttpError(404, `Gmail account ${email} is not connected`);
      let revoked = false;
      try {
        const res = await fetchImpl(REVOKE_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ token: sealer.open(account.refreshToken) }).toString(),
        });
        revoked = res.ok;
      } catch {
        // offline: still forget it locally
      }
      secrets.accounts.remove(email);
      secrets.contacts.removeAccount(email); // its contacted index (contacted.mjs)
      accessTokens.delete(email);
      return { revoked };
    },
  };
}
