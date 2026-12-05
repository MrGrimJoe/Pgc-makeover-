/**
 * Local sign-in without a Google account, for `npm run dev`, tests and scripts only.
 *
 * The Worker has no test sign-in at all: it only ever runs the real Google flow. This file stands in for
 * Google from the outside. It answers Google's token and certificate URLs with an ID token signed by a key
 * made on the spot, so the Worker verifies it exactly as it would a real one. Nothing here is imported by
 * the Worker, so none of it can be deployed.
 */
import worker from '../worker/index.ts';
import { normalizeUsername } from '../shared/username.ts';
import type { Env } from '../worker/types.ts';

const AUTHORIZE = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN = 'https://oauth2.googleapis.com/token';
const CERTS = 'https://www.googleapis.com/oauth2/v3/certs';
const KID = 'dialtone-local';

const b64 = (data: Uint8Array | string) => Buffer.from(data).toString('base64url');
let keys: Promise<CryptoKeyPair> | null = null;
const keyPair = () =>
  (keys ??= crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  ) as Promise<CryptoKeyPair>);

// Marked on the function itself: if something else replaces fetch (a test stub), it gets wrapped again
type Marked = typeof fetch & { fakeGoogle?: true };
function installFakeGoogle(): void {
  if ((globalThis.fetch as Marked).fakeGoogle) return;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === CERTS) {
      const jwk = await crypto.subtle.exportKey('jwk', (await keyPair()).publicKey);
      return Response.json({ keys: [{ ...jwk, kid: KID, alg: 'RS256', use: 'sig' }] });
    }
    if (url === TOKEN) {
      const code = new URLSearchParams(String(init?.body)).get('code') ?? '';
      if (!code.startsWith('local.')) return new Response('{}', { status: 400 });
      const claims = JSON.parse(Buffer.from(code.slice(6), 'base64url').toString());
      const now = Math.floor(Date.now() / 1000);
      const signed = `${b64(JSON.stringify({ alg: 'RS256', kid: KID }))}.${b64(
        JSON.stringify({ iss: 'https://accounts.google.com', iat: now, exp: now + 300, email_verified: true, ...claims }),
      )}`;
      const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', (await keyPair()).privateKey, new TextEncoder().encode(signed));
      return Response.json({ id_token: `${signed}.${b64(new Uint8Array(signature))}` });
    }
    return realFetch(input, init);
  }) as Marked;
  (globalThis.fetch as Marked).fakeGoogle = true;
}

/**
 * Like worker.fetch, except that starting a sign-in skips Google's consent screen.
 * Query parameters: as=<username> signs in as an existing account; mock_sub, mock_email and mock_name
 * choose a pretend Google account.
 */
export async function localFetch(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== '/api/auth/google' || env.ENVIRONMENT === 'production') return worker.fetch(request, env);

  const started = await worker.fetch(request, env);
  const location = started.headers.get('Location') ?? '';
  if (!location.startsWith(AUTHORIZE)) return started;
  const google = new URL(location).searchParams;

  let sub = `mock-google-sub-${url.searchParams.get('mock_sub') ?? '12345'}`.slice(0, 100);
  if (!url.searchParams.get('mock_sub')) sub = 'mock-google-sub-12345';
  let name = url.searchParams.get('mock_name') || 'Test User';
  const email = url.searchParams.get('mock_email') || undefined;
  const as = url.searchParams.get('as');
  if (as) {
    const row = await env.DB.prepare(
      'SELECT u.provider_subject AS sub, p.display_name AS name FROM profiles p JOIN users u ON u.id = p.user_id WHERE p.username_normalized = ?',
    )
      .bind(normalizeUsername(as))
      .first<{ sub: string; name: string }>();
    if (!row) return Response.json({ error: `User @${as} not found` }, { status: 400 });
    sub = row.sub;
    name = row.name;
  }

  installFakeGoogle();
  const code = `local.${b64(JSON.stringify({ sub, name, email, aud: env.GOOGLE_CLIENT_ID, nonce: google.get('nonce') }))}`;
  const headers = new Headers(started.headers);
  headers.set('Location', `/api/auth/callback?code=${code}&state=${encodeURIComponent(google.get('state')!)}`);
  return new Response(null, { status: 302, headers });
}
