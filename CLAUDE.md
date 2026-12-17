# Bio Study — Quiz Site

A Next.js (TypeScript) study app with fill-in-the-blank, multiple-choice, and select-multiple questions. Study sets, questions, and subjects live in Neon Postgres. Students type answers into blanks, get fuzzy-match grading, and see their score at the end.

## Stack

- **Next.js 16.4** (App Router, dynamic server rendering — NOT static export)
- **TypeScript**
- **Database**: Neon Postgres via `pg` `Pool` in `lib/db.ts` (`DATABASE_URL`)
- **Admin auth**: Neon Auth (`@neon/auth`) in `lib/auth/server.ts`; `lib/admin.ts` checks the session email against `ADMIN_EMAILS` (with fallback owner emails)
- **UI**: Tailwind CSS v4 + shadcn/Base UI components; IBM Plex Sans font (loaded in `app/layout.tsx`)
- **MCP server**: official `@modelcontextprotocol/sdk` Streamable HTTP endpoint at `/api/mcp`, with OAuth 2.1 for the single owner (see below)

## Project structure

```
app/
  layout.tsx            — root layout, font, metadata
  page.tsx              — home page (DB study set listing, server-rendered)
  quiz/[slug]/page.tsx  — quiz page from DB, renders QuizEngine
  learn/[slug]/page.tsx — learn mode from DB
  create/page.tsx       — admin set builder (requires admin session)
  api/admin/            — admin set/AI API routes (Neon admin session)
  api/mcp/route.ts      — MCP Streamable HTTP endpoint (OAuth bearer or static token)
  api/auth/[...path]/   — Neon Auth handler
  oauth/                — authorize, register, token, revoke endpoints
  .well-known/          — oauth-protected-resource and oauth-authorization-server metadata

components/
  QuizEngine.tsx        — quiz UI + grading (fill-in-blank, multiple choice, select-multiple)
  LearnEngine.tsx       — learn mode UI
  SetBuilder.tsx        — admin set editor

data/
  types.ts              — Question and QuizMeta interfaces
  *.ts                  — legacy static quiz files (DB study sets are the primary source)

lib/
  db.ts                 — pg Pool (`getDb`)
  content.ts            — getStudySets / getStudySet / getSubjects (what the site reads)
  admin-sets.ts         — validateQuestions, saveStudySet, slugify, parseTestAt
  quiz.ts               — shuffle, normalize, isFuzzyMatch, isSelectMultiple, gradeSelection
  admin.ts              — getAdminSession / isAdminEmail
  mcp/
    auth.ts             — OAuth helpers: hashing, PKCE, DCR allowlist, tokens, static token, owner password, rate limit
    db.ts               — mcpDb(), withTransaction(), test hook
    tools.ts            — compact study-set tools + validation/renumbering
    server.ts           — McpServer factory
    http.ts             — JSON/HTML/cookie helpers for OAuth routes

db/
  mcp-oauth.sql         — new OAuth tables (only allowed schema change)

tests/
  helpers.ts            — PGlite in-memory Postgres adapter
  tools.test.ts         — question rules, tool CRUD, find_replace, renumbering
  oauth.test.ts         — discovery, DCR, PKCE authorize, code reuse, refresh rotation, expiry/revoke, 401
```

## Database-backed study sets

The site reads study sets from `subjects`, `study_sets`, and `questions` through `lib/content.ts`. The admin builder (`/create`) and AI generator write through `lib/admin-sets.ts` (`validateQuestions` then `saveStudySet`). `questions` has a UNIQUE `(study_set_id, sort_order)` constraint; when reordering, move rows to a temporary offset first (e.g. `+100000`) and renumber in the same transaction.

## MCP server

Let Claude (including the Claude mobile app) create and edit study sets with small tool calls.

- **Endpoint**: `POST /api/mcp` (Streamable HTTP, JSON responses). `GET`/`DELETE` are also routed through the same auth check.
- **Env vars**: `SITE_URL` (required public origin), `MCP_OWNER_PASSWORD` (consent password), `MCP_AUTH_TOKEN` (optional static bearer token for Claude Code), plus existing `DATABASE_URL` and Neon Auth vars.
- **Auth**: OAuth 2.1 resource + authorization server for one owner. Discovery at `/.well-known/oauth-protected-resource` (and `/api/mcp` path variant) and `/.well-known/oauth-authorization-server`; DCR at `/oauth/register` with a redirect allowlist (Claude callbacks + `http://localhost` / `http://127.0.0.1` any port); PKCE S256 mandatory; consent at `/oauth/authorize` reuses `getAdminSession()` or asks for `MCP_OWNER_PASSWORD` (constant-time compare, basic rate limit, CSRF cookie); codes last 5 minutes and are single-use; access tokens last 1 hour; refresh tokens last 90 days and rotate; tokens/codes stored as SHA-256 hashes in `db/mcp-oauth.sql` tables; tokens are bound to the `resource` (`<SITE_URL>/api/mcp`).
- **Tools**: `create_set`, `list_sets`, `get_set`, `update_set`, `update_question`, `bulk_edit` (`rename_category`, `find_replace`), `add_questions`, `delete_questions`. Compact question input: `wrong` present → multiple choice; `wrong` + `answers` → select-multiple; `wrong` absent → fill-in-the-blank. All writes are validated with `validateQuestions` and run in a transaction. `update_question` is a targeted `UPDATE` (never `saveStudySet`'s delete/reinsert path).
- **Testing**: `npm test` runs Node's test runner through `tsx` against in-memory PGlite (`tests/helpers.ts`); it never touches production.

## Question format

Defined in `data/types.ts` (and stored in `questions` columns):

```ts
interface Question {
  cat: string;       // category badge shown on the card
  question: string;  // sentence with __________ for each blank
  answer: string;    // single answer, or comma-separated for multiple blanks
  choices?: string[]; // present → multiple-choice mode (single correct answer)
  answers?: string[]; // with choices → select-multiple ("select all that apply")
}
```

### Fill-in-the-blank (most common)
```ts
{ cat: "Bird's Egg", question: "The __________ is the thick outer covering of the egg.", answer: "shell" }
```

### Multiple blanks (answer is comma-separated)
```ts
{ cat: "Bird's Egg", question: "__________ protects the embryo from injury and keeps it __________.", answer: "amniotic fluid,moist" }
```

Alternate accepted spellings within one blank use `/`:
```ts
{ answer: "malar/zygomatic" }
```

### Multiple choice (add `choices` array)
```ts
{
  cat: "Common Bacteria",
  question: "Which bacterium causes pneumonia?",
  answer: "Streptococcus pneumoniae",
  choices: ["Streptococcus pneumoniae", "Streptococcus mutans", "Staphylococcus aureus", "Mycobacterium tuberculosis"]
}
```
The engine shuffles `choices` on every render. `answer` must exactly match one of the choices (character-for-character after trimming).

### Select multiple (add `choices` and `answers`)
```ts
{
  cat: "Common Bacteria",
  question: "Which of these are gram-positive bacteria?",
  answer: "Staphylococcus aureus | Streptococcus pneumoniae",  // derived: answers joined with " | "
  answers: ["Staphylococcus aureus", "Streptococcus pneumoniae"],
  choices: ["Staphylococcus aureus", "Streptococcus pneumoniae", "Escherichia coli", "Salmonella enterica"]
}
```
`answers` lists every correct choice, each matching an entry in `choices` with no duplicates. The student ticks any number of choices and presses Check; the question is all-or-nothing. Commas are fine inside a choice because `answers` is an array, not a delimited string. Works in both the quiz and learn engines (`isSelectMultiple` / `gradeSelection` in `lib/quiz.ts`).

**Database sets.** `questions.answers` (nullable `jsonb`) holds the same list. A row is select-multiple when `question_type = 'multiple_choice'`, `choices` is set and `answers` is a non-empty array; `answer` holds the correct choices joined with ` | `. The set builder has a "Select all that apply" toggle, and saving through it (or the admin API / MCP tools) validates that every entry in `answers` is one of the choices. To add one by hand:

```sql
INSERT INTO questions (study_set_id, sort_order, category, prompt, answer, question_type, choices, answers)
VALUES ('<set uuid>', <next sort_order>, 'Common Bacteria', 'Which of these are gram-positive bacteria?',
        'Staphylococcus aureus | Streptococcus pneumoniae', 'multiple_choice',
        '["Staphylococcus aureus","Streptococcus pneumoniae","Escherichia coli","Salmonella enterica"]',
        '["Staphylococcus aureus","Streptococcus pneumoniae"]');
```

`(study_set_id, sort_order)` is unique, and adding questions changes the set's question count, which resets any in-progress quiz round for that set. The AI generator does not produce select-multiple questions yet; the MCP `create_set` / `add_questions` tools do.

## Grading logic (`lib/quiz.ts`)

- **Exact match** — normalized (lowercase, stripped punctuation)
- **Fuzzy match** — only forgives a misspelling, marked correct with a "close enough" toast. The answer must start with the same letter; answers of 4 characters or fewer must be exact; 5–10 characters forgive one added, dropped or transposed letter (not a changed letter, since that turns a term into another: abduction/adduction); longer answers forgive up to two edits
- **Swap detection** — if a multi-blank answer has the right words in the wrong order, the engine catches it and tells the student

## Hydration gotcha

Never use `Math.random()` or `shuffle()` in `useState` initializers or during render — server and client will produce different results, causing a React hydration mismatch. Instead, initialize with the static value and shuffle inside a `useEffect` after mount. Guard the render with a `mounted` state flag so the server and client both render `null` until the client effect fires.

## Adding study sets

Use the admin builder at `/create`, or let Claude create a set through the MCP server (`create_set`). The old static quiz registry in `data/index.ts` is legacy.
