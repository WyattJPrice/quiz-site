-- OAuth 2.1 storage for the MCP server.
-- New tables only: this does not alter any existing table.
-- Only SHA-256 hashes of authorization codes and tokens are stored.

CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
  client_id text PRIMARY KEY,
  client_name text NOT NULL,
  redirect_uris jsonb NOT NULL,
  token_endpoint_auth_method text NOT NULL DEFAULT 'none',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS mcp_oauth_codes (
  id bigserial PRIMARY KEY,
  code_hash text NOT NULL,
  client_id text NOT NULL REFERENCES mcp_oauth_clients (client_id) ON DELETE CASCADE,
  redirect_uri text NOT NULL,
  code_challenge text NOT NULL,
  code_challenge_method text NOT NULL DEFAULT 'S256',
  resource text,
  scope text,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  revoked boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS mcp_oauth_codes_code_hash_idx
  ON mcp_oauth_codes (code_hash);

CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (
  id bigserial PRIMARY KEY,
  token_hash text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('access', 'refresh')),
  client_id text NOT NULL REFERENCES mcp_oauth_clients (client_id) ON DELETE CASCADE,
  resource text,
  scope text,
  expires_at timestamptz NOT NULL,
  revoked boolean NOT NULL DEFAULT false,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS mcp_oauth_tokens_token_hash_idx
  ON mcp_oauth_tokens (token_hash);

CREATE INDEX IF NOT EXISTS mcp_oauth_tokens_expires_at_idx
  ON mcp_oauth_tokens (expires_at);
