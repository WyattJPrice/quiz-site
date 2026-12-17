import {
  exchangeAuthorizationCode,
  exchangeRefreshToken,
  getClient,
} from '@/lib/mcp/auth';
import { jsonResponse, oauthError, readRequestParams } from '@/lib/mcp/http';

export const dynamic = 'force-dynamic';

function tokenError(result: { error: string; errorDescription: string }): Response {
  const status = result.error === 'server_error' ? 500 : 400;
  return oauthError(result.error, result.errorDescription, status);
}

export async function POST(request: Request) {
  try {
    const params = await readRequestParams(request);
    const grantType = params.grant_type;
    const clientId = params.client_id?.trim();
    if (!clientId) {
      return oauthError('invalid_client', 'client_id is required');
    }
    const client = await getClient(clientId);
    if (!client) {
      return oauthError('invalid_client', 'Unknown client_id');
    }

    if (grantType === 'authorization_code') {
      const code = params.code ?? '';
      const redirectUri = params.redirect_uri ?? '';
      const codeVerifier = params.code_verifier ?? '';
      if (!code || !redirectUri || !codeVerifier) {
        return oauthError(
          'invalid_request',
          'code, redirect_uri, and code_verifier are required'
        );
      }
      const result = await exchangeAuthorizationCode({
        code,
        clientId,
        redirectUri,
        codeVerifier,
        resource: params.resource,
      });
      if (!result.ok) return tokenError(result);
      return jsonResponse(result.tokens);
    }

    if (grantType === 'refresh_token') {
      const refreshToken = params.refresh_token ?? '';
      if (!refreshToken) {
        return oauthError('invalid_request', 'refresh_token is required');
      }
      const result = await exchangeRefreshToken({
        refreshToken,
        clientId,
        resource: params.resource,
      });
      if (!result.ok) return tokenError(result);
      return jsonResponse(result.tokens);
    }

    return oauthError(
      'unsupported_grant_type',
      'grant_type must be authorization_code or refresh_token'
    );
  } catch (err) {
    console.error(
      '[mcp/oauth] token endpoint failed:',
      err instanceof Error ? err.message : 'unknown error'
    );
    return oauthError('server_error', 'Token request failed', 500);
  }
}
