# Notre Dame Quiz Site

Made this to help me study, instead of buying Quizlet premium. 

## Features

- Light/dark mode toggle
- Learn mode (Quick Repetition of terms)
- Quiz Engine with multiple choice and fill in the blank
- Fuzzy matching
- LocalStorage progress saving

## MCP server

The site is also a remote MCP server so Claude (including the Claude mobile app) can create and edit study sets.

### Environment variables

Set these in Vercel (Project → Settings → Environment Variables):

| Variable | Required | Purpose |
| --- | --- | --- |
| `SITE_URL` | Yes | Public origin, e.g. `https://your-site.vercel.app`. Used for OAuth metadata and endpoints (never the Host header). |
| `MCP_OWNER_PASSWORD` | Yes | Password for the OAuth consent page. The consent step also accepts an existing admin session. |
| `MCP_AUTH_TOKEN` | No | Static bearer token for Claude Code. Constant-time compared. |

Apply [db/mcp-oauth.sql](db/mcp-oauth.sql) once in the Neon SQL editor. It creates three new tables (`mcp_oauth_clients`, `mcp_oauth_codes`, `mcp_oauth_tokens`) and does not change existing tables.

### Endpoint

```
https://<your-site>/api/mcp
```

It uses Streamable HTTP. OAuth discovery is at `/.well-known/oauth-protected-resource` and `/.well-known/oauth-authorization-server`. Unauthenticated requests get `401` with a `WWW-Authenticate` header.

### Add in Claude (custom connector)

1. Open Claude → Settings → Connectors → **Add custom connector**.
2. Name it (for example `Study Sets`) and enter `https://<your-site>/api/mcp`.
3. Approve the consent page. Enter `MCP_OWNER_PASSWORD`, or use an admin session if you are signed in.
4. In a chat, Claude can now call the tools: `create_set`, `list_sets`, `get_set`, `update_set`, `update_question`, `bulk_edit`, `add_questions`, `delete_questions`.

### Claude Code

```bash
claude mcp add --transport http study-sets https://<your-site>/api/mcp \
  --header "Authorization: Bearer <MCP_AUTH_TOKEN>"
```

### Tests

```bash
npm test
```

Tests use an in-memory Postgres (PGlite) and never touch the production database.
