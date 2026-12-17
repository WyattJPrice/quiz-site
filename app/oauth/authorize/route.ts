import {
  clearAuthFailures,
  createAuthorizationCode,
  generateToken,
  getClient,
  getResourceUrl,
  getSiteUrl,
  hasAdminSession,
  isOwnerPasswordConfigured,
  isRateLimited,
  normalizeResource,
  recordAuthFailure,
  requestClientKey,
  safeEqual,
  verifyOwnerPassword,
} from '@/lib/mcp/auth';
import {
  escapeHtml,
  htmlResponse,
  parseCookies,
  serializeCookie,
} from '@/lib/mcp/http';

export const dynamic = 'force-dynamic';

interface AuthorizeParams {
  clientId: string;
  clientName: string;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  codeChallengeMethod: 'S256';
  resource: string;
  scope: string | null;
}

type ValidateResult =
  | { ok: true; data: AuthorizeParams }
  | { ok: false; error: string; description: string };

async function validateAuthorizeParams(
  params: Record<string, string | null>
): Promise<ValidateResult> {
  const clientId = params.client_id?.trim() ?? '';
  if (!clientId) {
    return { ok: false, error: 'invalid_request', description: 'client_id is required' };
  }
  let client;
  try {
    client = await getClient(clientId);
  } catch (err) {
    console.error(
      '[mcp/oauth] client lookup failed:',
      err instanceof Error ? err.message : 'unknown error'
    );
    return { ok: false, error: 'server_error', description: 'Client lookup failed' };
  }
  if (!client) {
    return { ok: false, error: 'invalid_client', description: 'Unknown client_id' };
  }
  const redirectUri = params.redirect_uri ?? '';
  if (!redirectUri || !client.redirect_uris.includes(redirectUri)) {
    return {
      ok: false,
      error: 'invalid_request',
      description: 'redirect_uri is not registered for this client',
    };
  }
  if (params.response_type !== 'code') {
    return {
      ok: false,
      error: 'unsupported_response_type',
      description: 'response_type must be code',
    };
  }
  const codeChallenge = params.code_challenge?.trim() ?? '';
  const method = params.code_challenge_method ?? '';
  if (!codeChallenge || method !== 'S256') {
    return {
      ok: false,
      error: 'invalid_request',
      description: 'PKCE with code_challenge_method=S256 is required',
    };
  }
  const expectedResource = getResourceUrl();
  const rawResource = params.resource?.trim();
  const resource = rawResource ? normalizeResource(rawResource) : expectedResource;
  if (resource !== expectedResource) {
    return {
      ok: false,
      error: 'invalid_target',
      description: `resource must be ${expectedResource}`,
    };
  }
  const scope = params.scope?.trim() || null;
  const state = params.state ?? null;
  return {
    ok: true,
    data: {
      clientId: client.client_id,
      clientName: client.client_name,
      redirectUri,
      state,
      codeChallenge,
      codeChallengeMethod: 'S256',
      resource,
      scope,
    },
  };
}

function pageShell(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 24px;
         background: #f6f7f9; color: #111; }
  main { max-width: 420px; margin: 48px auto; background: #fff; border: 1px solid #ddd;
         border-radius: 12px; padding: 24px; }
  h1 { font-size: 20px; margin: 0 0 12px; }
  p { line-height: 1.45; }
  .client { font-weight: 600; }
  .meta { font-size: 12px; color: #555; word-break: break-all; }
  .error { background: #fde8e8; border: 1px solid #f5b5b5; color: #8a1c1c;
           padding: 10px 12px; border-radius: 8px; margin-bottom: 14px; }
  label { display: block; font-size: 13px; margin: 14px 0 6px; }
  input[type=password] { width: 100%; box-sizing: border-box; padding: 10px;
                         border: 1px solid #bbb; border-radius: 8px; font-size: 16px; }
  button { margin-top: 18px; width: 100%; padding: 11px; border: 0; border-radius: 8px;
           background: #111; color: #fff; font-size: 15px; cursor: pointer; }
</style>
</head>
<body><main>${body}</main></body>
</html>`;
}

function renderError(error: string, description: string): string {
  return pageShell(
    'Authorization error',
    `<h1>Authorization error</h1>
     <div class="error">${escapeHtml(error)}: ${escapeHtml(description)}</div>
     <p class="meta">Return to your app and try again.</p>`
  );
}

function hiddenInput(name: string, value: string): string {
  return `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`;
}

function renderConsentPage(
  params: AuthorizeParams,
  options: { csrf: string; adminSession: boolean; error?: string }
): string {
  const fields = [
    hiddenInput('response_type', 'code'),
    hiddenInput('client_id', params.clientId),
    hiddenInput('redirect_uri', params.redirectUri),
    hiddenInput('code_challenge', params.codeChallenge),
    hiddenInput('code_challenge_method', params.codeChallengeMethod),
    hiddenInput('resource', params.resource),
    hiddenInput('csrf', options.csrf),
  ];
  if (params.state !== null) fields.push(hiddenInput('state', params.state));
  if (params.scope) fields.push(hiddenInput('scope', params.scope));

  const errorBlock = options.error
    ? `<div class="error">${escapeHtml(options.error)}</div>`
    : '';
  const passwordBlock = options.adminSession
    ? `<p>You are signed in as the owner.</p>`
    : `<label for="password">Owner password</label>
       <input id="password" name="password" type="password" autocomplete="current-password" required>`;

  return pageShell(
    `Authorize ${params.clientName}`,
    `<h1>Authorize access</h1>
     ${errorBlock}
     <p><span class="client">${escapeHtml(params.clientName)}</span> wants to create and edit study sets on this site.</p>
     <p class="meta">Redirect: ${escapeHtml(params.redirectUri)}</p>
     <form method="post" action="/oauth/authorize">
       ${fields.join('\n       ')}
       ${passwordBlock}
       <button type="submit">Approve</button>
     </form>`
  );
}

function paramsFromSearchParams(searchParams: URLSearchParams): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const key of searchParams.keys()) {
    out[key] = searchParams.get(key);
  }
  return out;
}

function cookieOptions() {
  let secure = false;
  try {
    secure = getSiteUrl().startsWith('https://');
  } catch {
    secure = false;
  }
  return { maxAge: 600, path: '/oauth', secure, httpOnly: true, sameSite: 'Lax' as const };
}

export async function GET(request: Request) {
  try {
    const url = new URL(request.url);
    const valid = await validateAuthorizeParams(paramsFromSearchParams(url.searchParams));
    if (!valid.ok) {
      const status = valid.error === 'server_error' ? 500 : 400;
      return htmlResponse(renderError(valid.error, valid.description), status);
    }
    const csrf = generateToken(24);
    const adminSession = await hasAdminSession();
    const html = renderConsentPage(valid.data, { csrf, adminSession });
    return htmlResponse(html, 200, {
      'Set-Cookie': serializeCookie('mcp_oauth_csrf', csrf, cookieOptions()),
    });
  } catch (err) {
    console.error(
      '[mcp/oauth] authorize GET failed:',
      err instanceof Error ? err.message : 'unknown error'
    );
    return htmlResponse(renderError('server_error', 'Authorization server error'), 500);
  }
}

export async function POST(request: Request) {
  try {
    const form = new URLSearchParams(await request.text());
    const params = paramsFromSearchParams(form);
    const cookieToken = parseCookies(request.headers.get('cookie'))['mcp_oauth_csrf'] ?? '';
    const formToken = form.get('csrf') ?? '';
    if (!cookieToken || !formToken || !safeEqual(cookieToken, formToken)) {
      return htmlResponse(renderError('invalid_request', 'Invalid CSRF token'), 403);
    }
    const valid = await validateAuthorizeParams(params);
    if (!valid.ok) {
      const status = valid.error === 'server_error' ? 500 : 400;
      return htmlResponse(renderError(valid.error, valid.description), status);
    }
    const data = valid.data;
    const adminSession = await hasAdminSession();
    if (!adminSession) {
      const clientKey = requestClientKey(request);
      if (isRateLimited(clientKey)) {
        return htmlResponse(
          renderError('too_many_requests', 'Too many attempts. Wait and try again.'),
          429
        );
      }
      if (!isOwnerPasswordConfigured()) {
        return htmlResponse(
          renderError('server_error', 'MCP_OWNER_PASSWORD is not configured'),
          500
        );
      }
      const password = form.get('password') ?? '';
      if (!verifyOwnerPassword(password)) {
        recordAuthFailure(clientKey);
        return htmlResponse(
          renderConsentPage(data, {
            csrf: cookieToken,
            adminSession: false,
            error: 'Incorrect password.',
          }),
          401
        );
      }
      clearAuthFailures(clientKey);
    }

    const code = await createAuthorizationCode({
      clientId: data.clientId,
      redirectUri: data.redirectUri,
      codeChallenge: data.codeChallenge,
      codeChallengeMethod: data.codeChallengeMethod,
      resource: data.resource,
      scope: data.scope,
    });
    const location = new URL(data.redirectUri);
    location.searchParams.set('code', code);
    if (data.state !== null) location.searchParams.set('state', data.state);
    return new Response(null, {
      status: 303,
      headers: {
        Location: location.toString(),
        'Cache-Control': 'no-store',
        'Set-Cookie': serializeCookie('mcp_oauth_csrf', '', {
          ...cookieOptions(),
          maxAge: 0,
        }),
      },
    });
  } catch (err) {
    console.error(
      '[mcp/oauth] authorize POST failed:',
      err instanceof Error ? err.message : 'unknown error'
    );
    return htmlResponse(renderError('server_error', 'Authorization server error'), 500);
  }
}
