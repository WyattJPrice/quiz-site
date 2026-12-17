import { createOAuthClient, isAllowedRedirectUri } from '@/lib/mcp/auth';
import { jsonResponse, oauthError } from '@/lib/mcp/http';

export const dynamic = 'force-dynamic';

const GRANT_TYPES = ['authorization_code', 'refresh_token'];

export async function POST(request: Request) {
  let body: Record<string, unknown>;
  try {
    const parsed = await request.json();
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return oauthError('invalid_client_metadata', 'Body must be a JSON object');
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return oauthError('invalid_client_metadata', 'Invalid JSON body');
  }

  const authMethod = body.token_endpoint_auth_method;
  if (authMethod !== undefined && authMethod !== 'none') {
    return oauthError(
      'invalid_client_metadata',
      'Only public clients (token_endpoint_auth_method "none") are allowed'
    );
  }

  const redirectUris = body.redirect_uris;
  if (!Array.isArray(redirectUris) || redirectUris.length === 0) {
    return oauthError('invalid_redirect_uri', 'redirect_uris must be a non-empty array');
  }
  for (const uri of redirectUris) {
    if (typeof uri !== 'string' || !isAllowedRedirectUri(uri)) {
      return oauthError('invalid_redirect_uri', 'One or more redirect_uris are not allowed');
    }
  }

  if (body.grant_types !== undefined) {
    if (
      !Array.isArray(body.grant_types) ||
      body.grant_types.some((g) => typeof g !== 'string' || !GRANT_TYPES.includes(g))
    ) {
      return oauthError('invalid_client_metadata', 'Unsupported grant_types');
    }
  }
  if (body.response_types !== undefined) {
    if (
      !Array.isArray(body.response_types) ||
      body.response_types.some((r) => r !== 'code')
    ) {
      return oauthError('invalid_client_metadata', 'Only response_type "code" is supported');
    }
  }

  const clientName =
    typeof body.client_name === 'string' && body.client_name.trim()
      ? body.client_name.trim().slice(0, 100)
      : 'MCP client';

  try {
    const client = await createOAuthClient({
      client_name: clientName,
      redirect_uris: redirectUris as string[],
    });
    return jsonResponse(client, 201);
  } catch (err) {
    console.error(
      '[mcp/oauth] client registration failed:',
      err instanceof Error ? err.message : 'unknown error'
    );
    return oauthError('server_error', 'Client registration failed', 500);
  }
}
