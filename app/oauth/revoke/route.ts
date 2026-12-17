import { revokeToken } from '@/lib/mcp/auth';
import { jsonResponse, oauthError, readRequestParams } from '@/lib/mcp/http';

export const dynamic = 'force-dynamic';

export async function POST(request: Request) {
  try {
    const params = await readRequestParams(request);
    const token = params.token ?? '';
    if (!token) {
      return oauthError('invalid_request', 'token is required');
    }
    const clientId = params.client_id?.trim() || undefined;
    await revokeToken(token, clientId);
    return jsonResponse({});
  } catch (err) {
    console.error(
      '[mcp/oauth] revoke failed:',
      err instanceof Error ? err.message : 'unknown error'
    );
    return oauthError('server_error', 'Revocation failed', 500);
  }
}
