import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import type { Pool } from 'pg';
import { setMcpDb } from '@/lib/mcp/db';

const BASE_SCHEMA = `
CREATE TABLE subjects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  slug text NOT NULL,
  sort_order integer NOT NULL DEFAULT 0
);

CREATE TABLE study_sets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_id uuid NOT NULL REFERENCES subjects (id),
  slug text NOT NULL,
  title text NOT NULL,
  description text,
  test_at date,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE questions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  study_set_id uuid NOT NULL REFERENCES study_sets (id) ON DELETE CASCADE,
  sort_order integer NOT NULL,
  category text NOT NULL,
  prompt text NOT NULL,
  answer text NOT NULL,
  question_type text NOT NULL,
  choices jsonb,
  answers jsonb,
  UNIQUE (study_set_id, sort_order)
);
`;

export interface TestDb {
  pg: PGlite;
  pool: Pool;
  query: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }>;
}

export async function createTestDb(): Promise<TestDb> {
  const pg = new PGlite();
  await pg.exec(BASE_SCHEMA);
  const sqlPath = fileURLToPath(new URL('../db/mcp-oauth.sql', import.meta.url));
  await pg.exec(readFileSync(sqlPath, 'utf8'));

  const query = async (sql: string, params?: unknown[]) => {
    const result = await pg.query(sql, params);
    return {
      rows: result.rows,
      rowCount: result.affectedRows ?? result.rows.length,
    };
  };

  const pool = {
    query,
    connect: async () => ({ query, release: () => {} }),
  } as unknown as Pool;

  setMcpDb(pool);
  return { pg, pool, query: async <T,>(sql: string, params?: unknown[]) => (await query(sql, params)) as { rows: T[] } };
}
