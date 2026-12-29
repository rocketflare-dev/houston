# worker/auth/

Sign-in and sessions. Everything under `/api/auth` is public; the rest of `/api` sits behind `requireUser`.
Files: `index.ts` (`/me`, `/config`, `/logout`, mounts), `session.ts`, `magic-link.ts`, `google.ts`, `cli.ts`,
`dev-login.ts`; pure
helpers in `worker/lib/auth-utils.ts`, `magic-links.ts`, `google.ts`, `cli-tokens.ts`, `users.ts`. Tests:
`worker/lib/auth-routes.test.ts`, `google-routes.test.ts`, `magic-links.test.ts`, `magic-link-setting.test.ts`,
`cli-routes.test.ts`, `dev-login-routes.test.ts`.

## Sessions (`session.ts`)
- Cookie `__Host-hs_session` (HttpOnly, Lax, Secure, Path=/, no Domain); in local dev (`isDevMode`) the plain
  `hs_session`, Secure only on https, as Safari won't keep a Secure cookie from http://localhost (`cookieName`). 30 days, renewed when under 7 days remain; the `sessions` row id
  is the SHA-256 of the token. `last_seen_at` is written at most every 5 min. Disabled users never authenticate.
- `authenticate()`: an `Authorization` header means Bearer CLI token only (no cookie fallback). `c.get('auth')` is
  `{ via: 'session' | 'token', hash, tokenId? }`, or `{ via: 'mcp' }` for an MCP tool's own request (`asMcp`: known by the Request object, so nothing sent from outside can claim it). `POST /api/auth/logout` with a token revokes that token.
- `requireUser` (401 `unauthorized`), `requireAdmin` (404 `not_found`, so admin routes look absent).
- `safeReturnTo` (same-origin paths only), `appOrigin` (the request's origin in dev, `APP_URL` in production).

## Magic links (`magic-link.ts`, `lib/magic-links.ts`)
- Invite only: `POST /api/auth/magic-link` gives every valid address the same `{ ok: true }` (429 `rate_limited` past
  `AUTH_LIMIT`, per IP, so it tells nothing about accounts). A link is issued only to
  an existing, enabled user, sent after the response (`waitUntil`) so timing doesn't tell, and a repeat within 60 s is
  silently dropped (no 429, which would tell too). Links are single use, 15 min, and confirmed by a POST from the verify
  page (a button) so mail scanners can't use them.
- Dev (`APP_URL` localhost) without `RESEND_API_KEY` logs the link; production without it answers 503 `email_disabled`.
- `ADMIN_EMAIL` bootstraps the first admin, once: the first time it asks for a link it is upserted with `is_admin = 1`
  and `app_state.admin_bootstrapped_at` is set in the same batch. After that the address is ordinary (demoted,
  disabled or deleted, it gets nothing). `enabledUserId` is the one lookup both sign-in methods use.
- `MAGIC_LINKS_ENABLED` (`magicLinksOn`: on unless `"false"`): off, both routes 404, `/login` shows only Google,
  `/auth/verify` says links are off, and an invite emails `<APP_URL>/login` with no token (`deliverInvite`).

## Google (`google.ts`, `lib/google.ts`)
- On only with `GOOGLE_CLIENT_ID`, the `GOOGLE_CLIENT_SECRET` secret and `GOOGLE_ALLOWED_DOMAINS` (comma-separated) all
  set; otherwise `/api/auth/google/*` 404s and the button is hidden.
- `/start` sets `hs_google` (HttpOnly, Lax, path `/api/auth/google`, 10 min: state, nonce, PKCE verifier, return_to,
  HMAC-signed with a key derived from the client secret) and redirects (scope `openid email`, S256, `hd` as a hint).
- `/callback` checks the state, exchanges the code, verifies the ID token (RS256 against Google's JWKS, cached per
  isolate; `iss`, `aud`, `exp`, `nonce`), then requires `email_verified` and both `hd` and the address's domain on the
  list. Failures redirect to `/login?error=` `google_failed`, `google_cancelled` or `google_refused` (one answer for
  wrong domain, unverified, unknown and disabled).

## Dev login (`dev-login.ts`)
`POST /api/auth/dev-login` `{ returnTo? }` → `{ ok: true, returnTo }` (`safeReturnTo`): local dev only (`isDevMode(APP_URL)`,
the one dev check), anywhere else 404 `not_found` like an unknown route. Signs in as the admin with `createSession`
(`devAdminId` in `lib/users.ts`): the `ADMIN_EMAIL` user (bootstrapped as magic links would), else the first enabled
admin, else `ADMIN_EMAIL` or `admin@example.com` created as admin (and the bootstrap recorded). `/login` shows it as the
"Admin login" button. Still behind `crossOriginWrite`.

## Sign-in config
`GET /api/auth/config` → `{ google, magicLinks }`, `devLogin: true` in local dev only, plus `warning: 'no_sign_in_method'` when both are off
(`signInMethods` also warns once per isolate; invites answer 409 `no_sign_in_method` before creating anyone).

## CLI login (`cli.ts`, `lib/cli-tokens.ts`)
Device-code style, so it works over SSH: `POST /cli/start` `{ name }` → device code (secret, polled with, stored
hashed), user code `XXXX-XXXX` (20 consonants, `shared/cli-code.ts`), `verifyUrl` the bare `/cli` (never the code, so
a link can't carry someone else's login), 10 min, ≤ 500 pending (503 `busy`), 429 `rate_limited` past `AUTH_LIMIT`.
The `/cli` page takes the code typed or pasted (any case, dash optional; an old link's `?code=` is ignored and
dropped), looks it up with `GET /cli/pending` once complete (→ `login` with `ageS`, seconds since it started by the
server clock, shown as "started N s ago"; a wrong code is an error under the kept field), then at once POSTs
`/cli/confirm` (cookie session only, `Origin` required and ours); the next `POST /cli/poll` mints the token once (`used` after; `expired`, `invalid`). Tokens are `hsc_` + 43
base64url, prefix 12, 90 days sliding (each use, at most once a minute, moves `expires_at`). `GET|DELETE
/api/cli-tokens[/:id]`: your own. Disabling a user deletes sessions, links and pending CLI logins and revokes tokens and connected apps.

## Apps (the MCP server)
Other programs sign in as a user through OAuth, outside `/api/auth`: `worker/oauth.ts`, `worker/lib/mcp/CLAUDE.md`. The consent
page is behind the ordinary login (`/login?returnTo=/consent?request=…`, kept by every method), and its calls take a cookie
session only, like the CLI confirm. Their access tokens (`hsm_`) are not API tokens: `authenticate()` refuses them.

## Admin (`worker/admin.ts`, `lib/users.ts`)
List, invite (creates the user, sends a link or the login URL), make/remove admin, disable, enable, delete (removes
their CLI tokens and connected apps too). The last enabled admin can't be demoted, disabled or deleted (409 `last_admin`).
