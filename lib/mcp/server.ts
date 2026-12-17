import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerTools } from '@/lib/mcp/tools';

export function createMcpServer(): McpServer {
  const server = new McpServer(
    { name: 'study-sets', version: '1.0.0' },
    { capabilities: { tools: {} } }
  );
  registerTools(server);
  return server;
}
