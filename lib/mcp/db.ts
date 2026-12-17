import type { Pool, PoolClient } from 'pg';
import { getDb } from '@/lib/db';

let testPool: Pool | null = null;

/** Test hook: point MCP code at an in-memory database instead of DATABASE_URL. */
export function setMcpDb(pool: Pool | null): void {
  testPool = pool;
}

export function mcpDb(): Pool {
  return testPool ?? getDb();
}

export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolError';
  }
}

export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
