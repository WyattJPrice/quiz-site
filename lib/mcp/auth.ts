import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import type { PoolClient } from 'pg';
import { mcpDb, withTransaction } from '@/lib/mcp/db';

export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
export const REFRESH_TOKEN_TTL_DAYS = 90;
export const AUTH_CODE_TTL_SECONDS = 5 * 60;

export const CLAUDE_REDIRECT_URIS = [
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
];

export function getSiteUrl(): string {
  const raw = process.env.SITE_URL?.trim();
  if (!raw) throw new Error('SITE_URL is not configured');
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('SITE_URL is not a valid URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('SITE_URL must be http or https');
  }
  return raw.replace(/\/+$/, '');
}

export function getResourceUrl(): string {
  return `${getSiteUrl()}/api/mcp`;
}

export function normalizeResource(value: string): string {
  return value.trim().replace(/\/+$/, '');
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function generateToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/** Constant-time comparison for secrets (length differences are hidden by hashing). */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb);
}

export function isAllowedRedirectUri(uri: string): boolean {
  if (typeof uri !== 'string' || !uri) return false;
  if (CLAUDE_REDIRECT_URIS.includes(uri)) return true;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:') return false;
  if (url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') return false;
  if (url.username || url.password) return false;
  if (url.hash) return false;
  return true;
}

export function computeCodeChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'utf8').digest('base64url');
}

export function verifyPkce(verifier: string, challenge: string): boolean {
  if (!verifier || !challenge) return false;
  return safeEqual(computeCodeChallenge(verifier), challenge);
}

// ---- Static bearer token and owner password --------------------------------

export function isOwnerPasswordConfigured(): boolean {
  return !!process.env.MCP_OWNER_PASSWORD?.trim();
}

export function verifyOwnerPassword(password: string): boolean {
  const expected = process.env.MCP_OWNER_PASSWORD?.trim();
  if (!expected || typeof password !== 'string') return false;
  return safeEqual(password, expected);
}

export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get('authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return null;
  const token = match[1].trim();
  return token || null;
}

// ---- Basic in-memory rate limiting -----------------------------------------

const RATE_LIMIT_MAX = 5;
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const rateLimits = new Map<string, { count: number; resetAt: number }>();

export function requestClientKey(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim();
    if (first) return first;
  }
  const realIp = request.headers.get('x-real-ip')?.trim();
  if (realIp) return realIp;
  return 'unknown';
}

export function isRateLimited(key: string): boolean {
  const entry = rateLimits.get(key);
  if (!entry) return false;
  if (entry.resetAt <= Date.now()) {
    rateLimits.delete(key);
    return false;
  }
  return entry.count >= RATE_LIMIT_MAX;
}

export function recordAuthFailure(key: string): void {
  const now = Date.now();
  const entry = rateLimits.get(key);
  if (!entry || entry.resetAt <= now) {
    rateLimits.set(key, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return;
  }
  entry.count += 1;
}

export function clearAuthFailures(key: string): void {
  rateLimits.delete(key);
}

export function resetRateLimitsForTests(): void {
  rateLimits.clear();
}

// ---- Admin session reuse ----------------------------------------------------

/** True when the existing Neon admin session belongs to the owner. */
export async function hasAdminSession(): Promise<boolean> {
  if (!process.env.NEON_AUTH_BASE_URL || !process.env.NEON_AUTH_COOKIE_SECRET) {
    return false;
  }
  try {
    const { getAdminSession } = await import('@/lib/admin');
    return !!(await getAdminSession());
  } catch {
    return false;
  }
}

// ---- Access token verification ---------------------------------------------

export type AccessCheck =
  | { ok: true; clientId: string | null; resource: string | null; kind: 'static' | 'oauth' }
  | { ok: false };

export async function verifyAccessToken(
  token: string,
  expectedResource = getResourceUrl()
): Promise<AccessCheck> {
  if (!token) return { ok: false };
  try {
    const { rows } = await mcpDb().query<{
      client_id: string;
      resource: string | null;
      valid: boolean;
      revoked: boolean;
    }>(
      `SELECT client_id, resource, (expires_at > now()) AS valid, revoked
       FROM mcp_oauth_tokens
       WHERE token_hash = $1 AND kind = 'access'
       LIMIT 1`,
      [hashToken(token)]
    );
    const row = rows[0];
    if (!row || row.revoked || !row.valid) return { ok: false };
    const tokenResource = row.resource ? normalizeResource(row.resource) : expectedResource;
    if (tokenResource !== normalizeResource(expectedResource)) return { ok: false };
    return { ok: true, clientId: row.client_id, resource: tokenResource, kind: 'oauth' };
  } catch (err) {
    console.error(
      '[mcp] token verification failed:',
      err instanceof Error ? err.message : 'unknown error'
    );
    return { ok: false };
  }
}

export async function authenticateMcpRequest(request: Request): Promise<AccessCheck> {
  const token = extractBearerToken(request);
  if (!token) return { ok: false };
  const staticToken = process.env.MCP_AUTH_TOKEN?.trim();
  if (staticToken && safeEqual(token, staticToken)) {
    return { ok: true, clientId: null, resource: null, kind: 'static' };
  }
  return verifyAccessToken(token);
}

export function unauthorizedResponse(): Response {
  let site = '';
  try {
    site = getSiteUrl();
  } catch {
    site = '';
  }
  const header = site
    ? `Bearer resource_metadata="${site}/.well-known/oauth-protected-resource"`
    : 'Bearer';
  return new Response(JSON.stringify({ error: 'unauthorized' }), {
    status: 401,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'WWW-Authenticate': header,
    },
  });
}

// ---- Discovery metadata -----------------------------------------------------

export function protectedResourceMetadata() {
  const site = getSiteUrl();
  return {
    resource: `${site}/api/mcp`,
    authorization_servers: [site],
    bearer_methods_supported: ['header'],
  };
}

export function authorizationServerMetadata() {
  const site = getSiteUrl();
  return {
    issuer: site,
    authorization_endpoint: `${site}/oauth/authorize`,
    token_endpoint: `${site}/oauth/token`,
    registration_endpoint: `${site}/oauth/register`,
    revocation_endpoint: `${site}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
  };
}

// ---- Clients -----------------------------------------------------------------

export interface OAuthClient {
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  token_endpoint_auth_method: string;
}

function parseRedirectUris(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed.filter((v): v is string => typeof v === 'string');
    } catch {
      return [];
    }
  }
  return [];
}

export async function getClient(clientId: string): Promise<OAuthClient | null> {
  if (!clientId) return null;
  const { rows } = await mcpDb().query<OAuthClient>(
    `SELECT client_id, client_name, redirect_uris, token_endpoint_auth_method
     FROM mcp_oauth_clients
     WHERE client_id = $1`,
    [clientId]
  );
  const row = rows[0];
  if (!row) return null;
  return { ...row, redirect_uris: parseRedirectUris(row.redirect_uris) };
}

export async function createOAuthClient(input: {
  client_name: string;
  redirect_uris: string[];
}) {
  const clientId = randomUUID();
  const issuedAt = Math.floor(Date.now() / 1000);
  await mcpDb().query(
    `INSERT INTO mcp_oauth_clients (client_id, client_name, redirect_uris, token_endpoint_auth_method)
     VALUES ($1, $2, $3::jsonb, 'none')`,
    [clientId, input.client_name, JSON.stringify(input.redirect_uris)]
  );
  return {
    client_id: clientId,
    client_id_issued_at: issuedAt,
    client_name: input.client_name,
    redirect_uris: input.redirect_uris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
}

// ---- Authorization codes -----------------------------------------------------

export async function createAuthorizationCode(input: {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  resource: string;
  scope: string | null;
}): Promise<string> {
  const code = generateToken(32);
  await mcpDb().query(
    `INSERT INTO mcp_oauth_codes
       (code_hash, client_id, redirect_uri, code_challenge, code_challenge_method, resource, scope, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now() + interval '5 minutes')`,
    [
      hashToken(code),
      input.clientId,
      input.redirectUri,
      input.codeChallenge,
      input.codeChallengeMethod,
      input.resource,
      input.scope,
    ]
  );
  return code;
}

// ---- Tokens ------------------------------------------------------------------

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope?: string;
}

export type TokenResult =
  | { ok: true; tokens: TokenResponse }
  | { ok: false; error: string; errorDescription: string };

async function insertTokenRows(
  client: PoolClient,
  input: { clientId: string; resource: string; scope: string | null }
): Promise<TokenResponse> {
  const accessToken = generateToken(32);
  const refreshToken = generateToken(32);
  await client.query(
    `INSERT INTO mcp_oauth_tokens (token_hash, kind, client_id, resource, scope, expires_at)
     VALUES ($1, 'access', $2, $3, $4, now() + interval '1 hour')`,
    [hashToken(accessToken), input.clientId, input.resource, input.scope]
  );
  await client.query(
    `INSERT INTO mcp_oauth_tokens (token_hash, kind, client_id, resource, scope, expires_at)
     VALUES ($1, 'refresh', $2, $3, $4, now() + interval '90 days')`,
    [hashToken(refreshToken), input.clientId, input.resource, input.scope]
  );
  const tokens: TokenResponse = {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: refreshToken,
  };
  if (input.scope) tokens.scope = input.scope;
  return tokens;
}

interface CodeRow {
  id: string;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: string;
  resource: string | null;
  scope: string | null;
  valid: boolean;
  used_at: Date | null;
  revoked: boolean;
}

export async function exchangeAuthorizationCode(input: {
  code: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
  resource?: string;
}): Promise<TokenResult> {
  try {
    return await withTransaction(mcpDb(), async (client) => {
      const { rows } = await client.query<CodeRow>(
        `SELECT id, client_id, redirect_uri, code_challenge, code_challenge_method,
                resource, scope, (expires_at > now()) AS valid, used_at, revoked
         FROM mcp_oauth_codes
         WHERE code_hash = $1
         FOR UPDATE`,
        [hashToken(input.code)]
      );
      const row = rows[0];
      if (!row || row.revoked || row.used_at || !row.valid) {
        return {
          ok: false,
          error: 'invalid_grant',
          errorDescription: 'Invalid or expired authorization code',
        };
      }
      if (row.client_id !== input.clientId) {
        return { ok: false, error: 'invalid_grant', errorDescription: 'client_id mismatch' };
      }
      if (row.redirect_uri !== input.redirectUri) {
        return { ok: false, error: 'invalid_grant', errorDescription: 'redirect_uri mismatch' };
      }
      if (
        row.code_challenge_method !== 'S256' ||
        !verifyPkce(input.codeVerifier, row.code_challenge)
      ) {
        return { ok: false, error: 'invalid_grant', errorDescription: 'Invalid code_verifier' };
      }
      const expectedResource = getResourceUrl();
      const resource = normalizeResource(row.resource ?? expectedResource);
      if (resource !== expectedResource) {
        return { ok: false, error: 'invalid_target', errorDescription: 'Invalid resource' };
      }
      if (input.resource && normalizeResource(input.resource) !== resource) {
        return { ok: false, error: 'invalid_target', errorDescription: 'resource mismatch' };
      }
      const consumed = await client.query(
        `UPDATE mcp_oauth_codes
         SET used_at = now()
         WHERE id = $1 AND used_at IS NULL AND revoked = false
         RETURNING id`,
        [row.id]
      );
      if (consumed.rowCount !== 1) {
        return {
          ok: false,
          error: 'invalid_grant',
          errorDescription: 'Authorization code was already used',
        };
      }
      const tokens = await insertTokenRows(client, {
        clientId: row.client_id,
        resource,
        scope: row.scope,
      });
      return { ok: true, tokens };
    });
  } catch (err) {
    console.error(
      '[mcp] authorization code exchange failed:',
      err instanceof Error ? err.message : 'unknown error'
    );
    return { ok: false, error: 'server_error', errorDescription: 'Token exchange failed' };
  }
}

interface RefreshRow {
  id: string;
  client_id: string;
  resource: string | null;
  scope: string | null;
  valid: boolean;
  revoked: boolean;
}

export async function exchangeRefreshToken(input: {
  refreshToken: string;
  clientId: string;
  resource?: string;
}): Promise<TokenResult> {
  try {
    return await withTransaction(mcpDb(), async (client) => {
      const { rows } = await client.query<RefreshRow>(
        `SELECT id, client_id, resource, scope, (expires_at > now()) AS valid, revoked
         FROM mcp_oauth_tokens
         WHERE token_hash = $1 AND kind = 'refresh'
         FOR UPDATE`,
        [hashToken(input.refreshToken)]
      );
      const row = rows[0];
      if (!row || row.revoked || !row.valid) {
        return {
          ok: false,
          error: 'invalid_grant',
          errorDescription: 'Invalid or expired refresh token',
        };
      }
      if (row.client_id !== input.clientId) {
        return { ok: false, error: 'invalid_grant', errorDescription: 'client_id mismatch' };
      }
      const expectedResource = getResourceUrl();
      const resource = normalizeResource(row.resource ?? expectedResource);
      if (resource !== expectedResource) {
        return { ok: false, error: 'invalid_target', errorDescription: 'Invalid resource' };
      }
      if (input.resource && normalizeResource(input.resource) !== resource) {
        return { ok: false, error: 'invalid_target', errorDescription: 'resource mismatch' };
      }
      const rotated = await client.query(
        `UPDATE mcp_oauth_tokens
         SET revoked = true, revoked_at = now()
         WHERE id = $1 AND revoked = false
         RETURNING id`,
        [row.id]
      );
      if (rotated.rowCount !== 1) {
        return {
          ok: false,
          error: 'invalid_grant',
          errorDescription: 'Refresh token was already used',
        };
      }
      const tokens = await insertTokenRows(client, {
        clientId: row.client_id,
        resource,
        scope: row.scope,
      });
      return { ok: true, tokens };
    });
  } catch (err) {
    console.error(
      '[mcp] refresh token exchange failed:',
      err instanceof Error ? err.message : 'unknown error'
    );
    return { ok: false, error: 'server_error', errorDescription: 'Token refresh failed' };
  }
}

export async function revokeToken(token: string, clientId?: string): Promise<number> {
  const params: unknown[] = [hashToken(token)];
  let sql = `UPDATE mcp_oauth_tokens
             SET revoked = true, revoked_at = now()
             WHERE token_hash = $1 AND revoked = false`;
  if (clientId) {
    params.push(clientId);
    sql += ' AND client_id = $2';
  }
  const result = await mcpDb().query(sql, params);
  return result.rowCount ?? 0;
}
