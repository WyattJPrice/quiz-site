import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb, type TestDb } from './helpers';
import { setMcpDb } from '@/lib/mcp/db';
import {
  computeCodeChallenge,
  hashToken,
  resetRateLimitsForTests,
} from '@/lib/mcp/auth';
import { GET as protectedResourceGet } from '@/app/.well-known/oauth-protected-resource/[[...path]]/route';
import { GET as authServerGet } from '@/app/.well-known/oauth-authorization-server/[[...path]]/route';
import { POST as registerPost } from '@/app/oauth/register/route';
import { GET as authorizeGet, POST as authorizePost } from '@/app/oauth/authorize/route';
import { POST as tokenPost } from '@/app/oauth/token/route';
import { POST as revokePost } from '@/app/oauth/revoke/route';
import { POST as mcpPost } from '@/app/api/mcp/route';

const SITE = 'https://quiz.test';
const RESOURCE = `${SITE}/api/mcp`;
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const PASSWORD = 'owner-password-for-tests';
const STATIC_TOKEN = 'static-token-for-tests';
const VERIFIER = 'test-verifier-' + 'x'.repeat(40);
const CHALLENGE = computeCodeChallenge(VERIFIER);

process.env.SITE_URL = SITE;
process.env.MCP_OWNER_PASSWORD = PASSWORD;
process.env.MCP_AUTH_TOKEN = STATIC_TOKEN;
delete process.env.NEON_AUTH_BASE_URL;
delete process.env.NEON_AUTH_COOKIE_SECRET;

let db: TestDb;

beforeEach(async () => {
  db = await createTestDb();
  resetRateLimitsForTests();
  process.env.SITE_URL = SITE;
  process.env.MCP_OWNER_PASSWORD = PASSWORD;
  process.env.MCP_AUTH_TOKEN = STATIC_TOKEN;
});

afterEach(async () => {
  await db.pg.close();
  setMcpDb(null);
});

async function registerClient(
  overrides: Record<string, unknown> = {}
): Promise<{ status: number; body: Record<string, any> }> {
  const res = await registerPost(
    new Request(`${SITE}/oauth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        client_name: 'Claude Test',
        redirect_uris: [REDIRECT],
        ...overrides,
      }),
    })
  );
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

function authorizeRequest(params: Record<string, string>): Request {
  const qs = new URLSearchParams(params);
  return new Request(`${SITE}/oauth/authorize?${qs.toString()}`, { method: 'GET' });
}

async function getConsent(
  clientId: string,
  overrides: Record<string, string | null> = {}
) {
  const params: Record<string, string> = {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    state: 'state-123',
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
  };
  for (const [k, v] of Object.entries(overrides)) {
    if (v === null) delete params[k];
    else params[k] = v;
  }
  return authorizeGet(authorizeRequest(params));
}

function cookiePair(setCookie: string | null): string {
  assert.ok(setCookie, 'expected a Set-Cookie header');
  return setCookie.split(';')[0];
}

function csrfFromCookie(cookie: string): string {
  const value = cookie.slice(cookie.indexOf('=') + 1);
  return decodeURIComponent(value);
}

async function authorizeCode(
  clientId: string,
  overrides: Record<string, string> = {}
): Promise<{ code: string; state: string | null; redirect: string }> {
  const base: Record<string, string> = {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    state: 'state-abc',
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    ...overrides,
  };
  const getRes = await authorizeGet(authorizeRequest(base));
  assert.equal(getRes.status, 200);
  const cookie = cookiePair(getRes.headers.get('set-cookie'));
  const csrf = csrfFromCookie(cookie);
  const form = new URLSearchParams({
    ...base,
    resource: base.resource ?? RESOURCE,
    csrf,
    password: PASSWORD,
  });
  const postRes = await authorizePost(
    new Request(`${SITE}/oauth/authorize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie,
      },
      body: form.toString(),
    })
  );
  assert.equal(postRes.status, 303);
  const location = postRes.headers.get('location');
  assert.ok(location);
  const url = new URL(location);
  const code = url.searchParams.get('code');
  assert.ok(code);
  return { code, state: url.searchParams.get('state'), redirect: location };
}

function tokenRequest(params: Record<string, string>): Request {
  return new Request(`${SITE}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
}

function mcpInitialize(token: string): Request {
  return new Request(RESOURCE, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' },
      },
    }),
  });
}

test('discovery metadata is served from SITE_URL including path-suffixed variant', async () => {
  const baseRes = await protectedResourceGet(
    new Request(`${SITE}/.well-known/oauth-protected-resource`),
    { params: Promise.resolve({}) }
  );
  assert.equal(baseRes.status, 200);
  const base = await baseRes.json();
  assert.equal((base as any).resource, RESOURCE);
  assert.deepEqual((base as any).authorization_servers, [SITE]);

  const pathRes = await protectedResourceGet(
    new Request(`${SITE}/.well-known/oauth-protected-resource/api/mcp`),
    { params: Promise.resolve({ path: ['api', 'mcp'] }) }
  );
  assert.equal(pathRes.status, 200);
  assert.equal(((await pathRes.json()) as any).resource, RESOURCE);

  const asRes = await authServerGet(
    new Request(`${SITE}/.well-known/oauth-authorization-server`),
    { params: Promise.resolve({}) }
  );
  assert.equal(asRes.status, 200);
  const meta = (await asRes.json()) as Record<string, unknown>;
  assert.equal(meta.issuer, SITE);
  assert.equal(meta.authorization_endpoint, `${SITE}/oauth/authorize`);
  assert.equal(meta.token_endpoint, `${SITE}/oauth/token`);
  assert.equal(meta.registration_endpoint, `${SITE}/oauth/register`);
  assert.equal(meta.revocation_endpoint, `${SITE}/oauth/revoke`);
  assert.deepEqual(meta.response_types_supported, ['code']);
  assert.deepEqual(meta.grant_types_supported, ['authorization_code', 'refresh_token']);
  assert.deepEqual(meta.code_challenge_methods_supported, ['S256']);
  assert.deepEqual(meta.token_endpoint_auth_methods_supported, ['none']);
});

test('MCP endpoint returns 401 with WWW-Authenticate and accepts the static token', async () => {
  const unauth = await mcpPost(mcpInitialize(''));
  assert.equal(unauth.status, 401);
  assert.equal(
    unauth.headers.get('www-authenticate'),
    `Bearer resource_metadata="${SITE}/.well-known/oauth-protected-resource"`
  );

  const bad = await mcpPost(mcpInitialize('not-a-real-token'));
  assert.equal(bad.status, 401);
  assert.match(bad.headers.get('www-authenticate') ?? '', /resource_metadata=/);

  const staticRes = await mcpPost(mcpInitialize(STATIC_TOKEN));
  assert.equal(staticRes.status, 200);
  const body = (await staticRes.json()) as any;
  assert.ok(body.result);
  assert.ok(body.result.serverInfo);

  const toolsRes = await mcpPost(
    new Request(RESOURCE, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${STATIC_TOKEN}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
    })
  );
  assert.equal(toolsRes.status, 200);
  const toolsBody = (await toolsRes.json()) as any;
  const names = toolsBody.result.tools.map((t: { name: string }) => t.name).sort();
  assert.deepEqual(names, [
    'add_questions',
    'bulk_edit',
    'create_set',
    'delete_questions',
    'get_set',
    'list_sets',
    'update_question',
    'update_set',
  ]);
});

test('registration allows only the redirect allowlist and public clients', async () => {
  const ok = await registerClient({
    redirect_uris: [
      REDIRECT,
      'https://claude.com/api/mcp/auth_callback',
      'http://localhost:3000/callback',
      'http://127.0.0.1:8765/cb',
      'http://localhost',
    ],
  });
  assert.equal(ok.status, 201);
  assert.ok(ok.body.client_id);
  assert.equal(ok.body.token_endpoint_auth_method, 'none');
  assert.deepEqual(ok.body.grant_types, ['authorization_code', 'refresh_token']);
  assert.equal(ok.body.response_types[0], 'code');

  const badRedirect = await registerClient({ redirect_uris: ['https://evil.example/cb'] });
  assert.equal(badRedirect.status, 400);
  assert.equal(badRedirect.body.error, 'invalid_redirect_uri');

  const mixed = await registerClient({
    redirect_uris: [REDIRECT, 'https://evil.example/cb'],
  });
  assert.equal(mixed.status, 400);
  assert.equal(mixed.body.error, 'invalid_redirect_uri');

  const localhostLookalike = await registerClient({
    redirect_uris: ['http://localhost.evil.com/cb'],
  });
  assert.equal(localhostLookalike.status, 400);

  const httpsLocalhost = await registerClient({ redirect_uris: ['https://localhost/cb'] });
  assert.equal(httpsLocalhost.status, 400);

  const secretClient = await registerClient({
    token_endpoint_auth_method: 'client_secret_basic',
  });
  assert.equal(secretClient.status, 400);
  assert.equal(secretClient.body.error, 'invalid_client_metadata');

  const empty = await registerClient({ redirect_uris: [] });
  assert.equal(empty.status, 400);
});

test('authorize rejects missing PKCE, plain PKCE, and unregistered redirect_uri', async () => {
  const client = await registerClient();

  const noPkce = await getConsent(client.body.client_id, {
    code_challenge: null,
    code_challenge_method: null,
  });
  assert.equal(noPkce.status, 400);
  assert.equal(noPkce.headers.get('location'), null);
  const noPkceBody = await noPkce.text();
  assert.match(noPkceBody, /PKCE/);

  const plain = await getConsent(client.body.client_id, {
    code_challenge_method: 'plain',
  });
  assert.equal(plain.status, 400);
  assert.equal(plain.headers.get('location'), null);

  const badRedirect = await getConsent(client.body.client_id, {
    redirect_uri: 'https://evil.example/callback',
  });
  assert.equal(badRedirect.status, 400);
  assert.equal(badRedirect.headers.get('location'), null);

  const badResource = await getConsent(client.body.client_id, {
    resource: 'https://other.example/api/mcp',
  });
  assert.equal(badResource.status, 400);
  assert.equal(badResource.headers.get('location'), null);
});

test('consent page requires CSRF and the owner password, then redirects with state', async () => {
  const client = await registerClient();
  const clientId = client.body.client_id;

  const getRes = await getConsent(clientId);
  assert.equal(getRes.status, 200);
  const html = await getRes.text();
  assert.match(html, /Claude Test/);
  assert.match(html, /name="csrf"/);
  assert.match(html, /type="password"/);
  const cookie = cookiePair(getRes.headers.get('set-cookie'));
  const csrf = csrfFromCookie(cookie);
  assert.ok(csrf.length > 10);

  const baseForm: Record<string, string> = {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    state: 'keep-me',
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    resource: RESOURCE,
    csrf,
    password: PASSWORD,
  };

  const noCsrf = await authorizePost(
    new Request(`${SITE}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
      body: new URLSearchParams({ ...baseForm, csrf: '' }).toString(),
    })
  );
  assert.equal(noCsrf.status, 403);

  const wrongCsrf = await authorizePost(
    new Request(`${SITE}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
      body: new URLSearchParams({ ...baseForm, csrf: 'wrong-token' }).toString(),
    })
  );
  assert.equal(wrongCsrf.status, 403);

  const badCookieCsrf = await authorizePost(
    new Request(`${SITE}/oauth/authorize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: 'mcp_oauth_csrf=other-token',
      },
      body: new URLSearchParams(baseForm).toString(),
    })
  );
  assert.equal(badCookieCsrf.status, 403);

  const wrongPassword = await authorizePost(
    new Request(`${SITE}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
      body: new URLSearchParams({ ...baseForm, password: 'nope' }).toString(),
    })
  );
  assert.equal(wrongPassword.status, 401);
  assert.match(await wrongPassword.text(), /Incorrect password/);
  const codesAfterWrong = await db.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM mcp_oauth_codes'
  );
  assert.equal(codesAfterWrong.rows[0].count, 0);

  const ok = await authorizePost(
    new Request(`${SITE}/oauth/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', cookie },
      body: new URLSearchParams(baseForm).toString(),
    })
  );
  assert.equal(ok.status, 303);
  const location = new URL(ok.headers.get('location') ?? '');
  assert.equal(`${location.origin}${location.pathname}`, REDIRECT);
  assert.ok(location.searchParams.get('code'));
  assert.equal(location.searchParams.get('state'), 'keep-me');

  const rawCode = location.searchParams.get('code') ?? '';
  const stored = await db.query<{ code_hash: string; resource: string }>(
    'SELECT code_hash, resource FROM mcp_oauth_codes'
  );
  assert.equal(stored.rows.length, 1);
  assert.equal(stored.rows[0].code_hash, hashToken(rawCode));
  assert.notEqual(stored.rows[0].code_hash, rawCode);
  assert.equal(stored.rows[0].resource, RESOURCE);
});

test('owner password attempts are rate limited', async () => {
  const client = await registerClient();
  const clientId = client.body.client_id;
  const getRes = await getConsent(clientId);
  const cookie = cookiePair(getRes.headers.get('set-cookie'));
  const csrf = csrfFromCookie(cookie);
  const form = {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    resource: RESOURCE,
    csrf,
  };
  for (let i = 0; i < 5; i += 1) {
    const res = await authorizePost(
      new Request(`${SITE}/oauth/authorize`, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie,
          'x-forwarded-for': '203.0.113.9',
        },
        body: new URLSearchParams({ ...form, password: 'wrong' }).toString(),
      })
    );
    assert.equal(res.status, 401);
  }
  const limited = await authorizePost(
    new Request(`${SITE}/oauth/authorize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie,
        'x-forwarded-for': '203.0.113.9',
      },
      body: new URLSearchParams({ ...form, password: 'wrong' }).toString(),
    })
  );
  assert.equal(limited.status, 429);
});

test('authorization code exchange verifies PKCE, is single-use, and rotates refresh tokens', async () => {
  const client = await registerClient();
  const clientId = client.body.client_id;
  const { code, state } = await authorizeCode(clientId);
  assert.equal(state, 'state-abc');

  // Wrong verifier fails and does not issue tokens.
  const wrongVerifier = await tokenPost(
    tokenRequest({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: 'wrong-verifier-' + 'y'.repeat(40),
    })
  );
  assert.equal(wrongVerifier.status, 400);
  assert.equal(((await wrongVerifier.json()) as any).error, 'invalid_grant');

  const exchanged = await tokenPost(
    tokenRequest({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
    })
  );
  assert.equal(exchanged.status, 200);
  const tokens = (await exchanged.json()) as any;
  assert.equal(tokens.token_type, 'Bearer');
  assert.equal(tokens.expires_in, 3600);
  assert.ok(tokens.access_token);
  assert.ok(tokens.refresh_token);

  // Code reuse is rejected.
  const reuse = await tokenPost(
    tokenRequest({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
    })
  );
  assert.equal(reuse.status, 400);
  assert.equal(((await reuse.json()) as any).error, 'invalid_grant');

  // Access token works on the MCP endpoint.
  const accessRes = await mcpPost(mcpInitialize(tokens.access_token));
  assert.equal(accessRes.status, 200);

  // Refresh rotation: old token is revoked, new tokens work.
  const refreshed = await tokenPost(
    tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: clientId,
    })
  );
  assert.equal(refreshed.status, 200);
  const next = (await refreshed.json()) as any;
  assert.ok(next.access_token);
  assert.ok(next.refresh_token);
  assert.notEqual(next.access_token, tokens.access_token);
  assert.notEqual(next.refresh_token, tokens.refresh_token);

  const oldRefresh = await tokenPost(
    tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: clientId,
    })
  );
  assert.equal(oldRefresh.status, 400);
  assert.equal(((await oldRefresh.json()) as any).error, 'invalid_grant');

  const nextAccessRes = await mcpPost(mcpInitialize(next.access_token));
  assert.equal(nextAccessRes.status, 200);

  const again = await tokenPost(
    tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: next.refresh_token,
      client_id: clientId,
    })
  );
  assert.equal(again.status, 200);
  const third = (await again.json()) as any;
  assert.ok(third.access_token);

  // Token rows only store hashes.
  const stored = await db.query<{ token_hash: string }>(
    'SELECT token_hash FROM mcp_oauth_tokens'
  );
  for (const row of stored.rows) {
    assert.match(row.token_hash, /^[0-9a-f]{64}$/);
  }
  assert.ok(!stored.rows.some((r) => r.token_hash === third.access_token));
});

test('revoked and expired tokens are rejected with 401', async () => {
  const client = await registerClient();
  const clientId = client.body.client_id;
  const { code } = await authorizeCode(clientId);
  const exchanged = await tokenPost(
    tokenRequest({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
    })
  );
  const tokens = (await exchanged.json()) as any;

  const revoke = await revokePost(
    new Request(`${SITE}/oauth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        token: tokens.access_token,
        client_id: clientId,
      }).toString(),
    })
  );
  assert.equal(revoke.status, 200);

  const revokedRes = await mcpPost(mcpInitialize(tokens.access_token));
  assert.equal(revokedRes.status, 401);
  assert.match(
    revokedRes.headers.get('www-authenticate') ?? '',
    /resource_metadata="https:\/\/quiz\.test\/\.well-known\/oauth-protected-resource"/
  );

  // Refresh after revoking the refresh token fails.
  const revokeRefresh = await revokePost(
    new Request(`${SITE}/oauth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        token: tokens.refresh_token,
        client_id: clientId,
      }).toString(),
    })
  );
  assert.equal(revokeRefresh.status, 200);
  const revokedRefresh = await tokenPost(
    tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh_token,
      client_id: clientId,
    })
  );
  assert.equal(revokedRefresh.status, 400);
  assert.equal(((await revokedRefresh.json()) as any).error, 'invalid_grant');

  // Unknown token revocation still returns 200 (RFC 7009).
  const unknownRevoke = await revokePost(
    new Request(`${SITE}/oauth/revoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: 'does-not-exist' }).toString(),
    })
  );
  assert.equal(unknownRevoke.status, 200);

  // Expired access token is rejected.
  const { code: code2 } = await authorizeCode(clientId);
  const exchanged2 = await tokenPost(
    tokenRequest({
      grant_type: 'authorization_code',
      code: code2,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
    })
  );
  assert.equal(exchanged2.status, 200);
  const tokens2 = (await exchanged2.json()) as any;
  await db.query(
    `UPDATE mcp_oauth_tokens
     SET expires_at = now() - interval '1 minute'
     WHERE token_hash = $1`,
    [hashToken(tokens2.access_token)]
  );
  const expiredAccess = await mcpPost(mcpInitialize(tokens2.access_token));
  assert.equal(expiredAccess.status, 401);
  assert.match(expiredAccess.headers.get('www-authenticate') ?? '', /resource_metadata=/);

  // Expired refresh token is rejected.
  await db.query(
    `UPDATE mcp_oauth_tokens
     SET expires_at = now() - interval '1 minute'
     WHERE token_hash = $1`,
    [hashToken(tokens2.refresh_token)]
  );
  const expiredRefresh = await tokenPost(
    tokenRequest({
      grant_type: 'refresh_token',
      refresh_token: tokens2.refresh_token,
      client_id: clientId,
    })
  );
  assert.equal(expiredRefresh.status, 400);
  assert.equal(((await expiredRefresh.json()) as any).error, 'invalid_grant');
});

test('tokens are bound to the authorized resource', async () => {
  const client = await registerClient();
  const clientId = client.body.client_id;
  const { code } = await authorizeCode(clientId, { resource: RESOURCE });
  const exchanged = await tokenPost(
    tokenRequest({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
      resource: RESOURCE,
    })
  );
  assert.equal(exchanged.status, 200);
  const tokens = (await exchanged.json()) as any;

  const stored = await db.query<{ resource: string }>(
    'SELECT resource FROM mcp_oauth_tokens WHERE token_hash = $1',
    [hashToken(tokens.access_token)]
  );
  assert.equal(stored.rows[0].resource, RESOURCE);

  // A token bound to a different resource is rejected.
  await db.query(
    'UPDATE mcp_oauth_tokens SET resource = $1 WHERE token_hash = $2',
    ['https://other.example/api/mcp', hashToken(tokens.access_token)]
  );
  const wrongResource = await mcpPost(mcpInitialize(tokens.access_token));
  assert.equal(wrongResource.status, 401);

  // Token request with a mismatched resource is rejected.
  const { code: code2 } = await authorizeCode(clientId);
  const mismatch = await tokenPost(
    tokenRequest({
      grant_type: 'authorization_code',
      code: code2,
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
      resource: 'https://other.example/api/mcp',
    })
  );
  assert.equal(mismatch.status, 400);
  assert.equal(((await mismatch.json()) as any).error, 'invalid_target');
});
