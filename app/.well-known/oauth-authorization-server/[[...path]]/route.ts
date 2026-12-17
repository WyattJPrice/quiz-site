import { authorizationServerMetadata } from '@/lib/mcp/auth';
import { jsonResponse } from '@/lib/mcp/http';

export const dynamic = 'force-dynamic';

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ path?: string[] }> }
) {
  try {
    const { path } = await params;
    if (path && path.length > 0 && path.join('/') !== 'api/mcp') {
      return jsonResponse({ error: 'not_found' }, 404);
    }
    return jsonResponse(authorizationServerMetadata());
  } catch (err) {
    console.error(
      '[mcp/oauth] authorization server metadata failed:',
      err instanceof Error ? err.message : 'unknown error'
    );
    return jsonResponse({ error: 'server_error' }, 500);
  }
}
