import { describe, it, expect, beforeEach } from 'vitest';
import worker from '../worker/index.ts';
import { localFetch } from '../dev/fake-google.ts';
import { startSignup } from './_helpers.ts';
import { createSqliteD1 } from '../worker/db/sqlite-d1.ts';
import { runMigrations } from '../worker/db/migrate.ts';
import { encodeOAuthState, base64UrlEncode, verifyGoogleIdToken } from '../worker/auth.ts';
import type { Env } from '../worker/types.ts';

describe('Google OAuth & Session Authentication', () => {
  let env: Env;

  beforeEach(async () => {
    const db = createSqliteD1(':memory:');
    await runMigrations(db);
    env = {
      DB: db,
      APP_URL: 'http://localhost:3000',
      GOOGLE_CLIENT_ID: 'test-google-client-id.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'test-google-client-secret',
      ENVIRONMENT: 'development',
    };
  });

  it('GET /api/auth/google initiates PKCE flow and sets cookie without Secure flag in development', async () => {
    const req = new Request('http://localhost:3000/api/auth/google', { method: 'GET' });
    const res = await worker.fetch(req, env);

    expect(res.status).toBe(302);
    const location = res.headers.get('Location');
    expect(location).toBeDefined();
    expect(location).toContain('code_challenge=');
    expect(location).toContain('code_challenge_method=S256');
    expect(location).toContain('state=');
    expect(location).toContain('nonce=');

    // In development: HttpOnly & SameSite=Lax present, but NOT Secure (so Safari on http://localhost accepts it)
    const setCookie = res.headers.get('Set-Cookie');
    expect(setCookie).toBeDefined();
    expect(setCookie).toContain('oauth_state=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).not.toContain('Secure');
  });

  it('GET /api/auth/google sets Secure flag on cookies in production', async () => {
    const prodEnv: Env = {
      ...env,
      ENVIRONMENT: 'production',
      GOOGLE_CLIENT_ID: 'real-client-id.apps.googleusercontent.com',
    };

    const req = new Request('http://localhost:3000/api/auth/google', { method: 'GET' });
    const res = await worker.fetch(req, prodEnv);

    expect(res.status).toBe(302);
    const setCookie = res.headers.get('Set-Cookie');
    expect(setCookie).toBeDefined();
    expect(setCookie).toContain('oauth_state=');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('Path=/api/auth/callback');
  });

  it('the Worker has no test sign-in: mock parameters are ignored and the callback needs the state cookie', async () => {
    const start = await worker.fetch(new Request('http://localhost:3000/api/auth/google?mock=true&as=alice'), env);
    expect(start.headers.get('Location')).toMatch(/^https:\/\/accounts\.google\.com\//);
    const res = await worker.fetch(new Request('http://localhost:3000/api/auth/callback?code=mock_code&state=s123&mock=true&as=alice'), env);
    expect(res.status).toBe(400);
    expect(res.headers.get('Set-Cookie') ?? '').not.toContain('session_id=');
  });

  it('local stand-in: signs up through the real callback and never in production', async () => {
    const { cookie, location } = await startSignup(env, { sub: 's1', email: 'new.student@gmail.com', name: 'New Student' });
    expect(location).toBe('/?signup=1');
    expect(cookie).toContain('signup_ticket=tkt_');
    const ticket = await env.DB.prepare('SELECT provider_subject, email, display_name FROM signup_tickets').first();
    expect(ticket).toMatchObject({ provider_subject: 'mock-google-sub-s1', email: 'new.student@gmail.com', display_name: 'New Student' });
    expect((await env.DB.prepare('SELECT * FROM users').all()).results.length).toBe(0);
    const prod = await localFetch(new Request('http://localhost:3000/api/auth/google?mock=true'), { ...env, ENVIRONMENT: 'production' });
    expect(prod.headers.get('Location')).toMatch(/^https:\/\/accounts\.google\.com\//);
  });

  it('local stand-in: as=<username> signs in as that account', async () => {
    await env.DB.prepare('INSERT INTO users (id, provider_subject, created_at, status) VALUES (?, ?, ?, ?)').bind('usr_alice', 'mock-google-sub-alice', new Date().toISOString(), 'active').run();
    await env.DB.prepare('INSERT INTO profiles (user_id, username, username_normalized, display_name, bio) VALUES (?, ?, ?, ?, ?)').bind('usr_alice', 'alice', 'alice', 'Alice Adams', '').run();
    const start = await localFetch(new Request('http://localhost:3000/api/auth/google?as=alice'), env);
    const state = start.headers.get('Set-Cookie')!.split(';')[0]!;
    const res = await worker.fetch(new Request(`http://localhost:3000${start.headers.get('Location')}`, { headers: { Cookie: state } }), env);
    const sessionId = /session_id=([^;]+)/.exec(res.headers.get('Set-Cookie') ?? '')?.[1];
    expect((await env.DB.prepare('SELECT user_id FROM sessions WHERE id = ?').bind(sessionId).first<{ user_id: string }>())?.user_id).toBe('usr_alice');
  });

  it('the seed refuses outside development and when target is not .local-dev-d1.sqlite', async () => {
    const { seedDevDatabase } = await import('../scripts/seed-dev.ts');

    // Refuses when ENVIRONMENT is production
    await expect(seedDevDatabase(undefined, 'production')).rejects.toThrow('Refusing to seed: ENVIRONMENT cannot be production');

    // Refuses when target is remote or not .local-dev-d1.sqlite
    await expect(seedDevDatabase('/tmp/remote-database.sqlite', 'development')).rejects.toThrow('Refusing to seed: target must be .local-dev-d1.sqlite only');
  });

  it('auth callback with a bad state is rejected with 400', async () => {
    const validCookieState = 'valid_secret_state_123';
    const cookiePayload = encodeOAuthState({
      state: validCookieState,
      codeVerifier: 'verifier_string_abcdef',
      nonce: 'nonce_secret_xyz',
      createdAt: Date.now(),
    });

    const badStateUrl = 'http://localhost:3000/api/auth/callback?code=some_code&state=bad_tampered_state';
    const req = new Request(badStateUrl, {
      method: 'GET',
      headers: {
        Cookie: `oauth_state=${cookiePayload}`,
      },
    });

    const res = await worker.fetch(req, env);

    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('Invalid OAuth state parameter');
  });

  it('auth callback with missing state cookie is rejected with 400 for non-mock codes', async () => {
    const req = new Request('http://localhost:3000/api/auth/callback?code=some_code&state=any_state', {
      method: 'GET',
    });

    const res = await worker.fetch(req, env);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain('Missing OAuth state cookie');
  });

  it('GET /api/auth/google rejects an unknown intent', async () => {
    const res = await worker.fetch(
      new Request('http://localhost:3000/api/auth/google?intent=admin', { method: 'GET' }),
      env
    );
    expect(res.status).toBe(400);
  });

  it('verifyGoogleIdToken requires email_verified', async () => {
    const header = base64UrlEncode(JSON.stringify({ alg: 'none' }));
    const payloadUnverified = base64UrlEncode(
      JSON.stringify({
        iss: 'https://accounts.google.com',
        aud: 'client-123',
        sub: 'sub-123',
        nonce: 'nonce-123',
        exp: Math.floor(Date.now() / 1000) + 3600,
        email_verified: false,
      })
    );
    const fakeToken = `${header}.${payloadUnverified}.signature`;

    await expect(
      verifyGoogleIdToken(fakeToken, 'client-123', 'nonce-123', { allowTestBypass: true })
    ).rejects.toThrow('Email address is not verified');

    // Verified email succeeds
    const payloadVerified = base64UrlEncode(
      JSON.stringify({
        iss: 'https://accounts.google.com',
        aud: 'client-123',
        sub: 'sub-123',
        nonce: 'nonce-123',
        exp: Math.floor(Date.now() / 1000) + 3600,
        email_verified: true,
      })
    );
    const verifiedToken = `${header}.${payloadVerified}.signature`;

    const result = await verifyGoogleIdToken(verifiedToken, 'client-123', 'nonce-123', {
      allowTestBypass: true,
    });
    expect(result.sub).toBe('sub-123');
  });

  it('POST /api/auth/logout deletes the session and clears session cookie', async () => {
    await env.DB.prepare(
      'INSERT INTO users (id, provider_subject, created_at, status) VALUES (?, ?, ?, ?)'
    )
      .bind('usr_1', 'sub_1', new Date().toISOString(), 'active')
      .run();

    await env.DB.prepare(
      'INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)'
    )
      .bind('sess_active_123', 'usr_1', new Date(Date.now() + 86400000).toISOString())
      .run();

    const req = new Request('http://localhost:3000/api/auth/logout', {
      method: 'POST',
      headers: {
        Cookie: 'session_id=sess_active_123',
      },
    });

    const res = await worker.fetch(req, env);
    expect(res.status).toBe(200);

    const checkSession = await env.DB.prepare('SELECT * FROM sessions WHERE id = ?')
      .bind('sess_active_123')
      .first();
    expect(checkSession).toBeNull();

    const setCookie = res.headers.get('Set-Cookie');
    expect(setCookie).toContain('Max-Age=0');
  });
});
