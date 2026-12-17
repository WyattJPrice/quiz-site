import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { PoolClient } from 'pg';
import {
  ANSWERS_SEPARATOR,
  parseTestAt,
  saveStudySet,
  slugify,
  validateQuestions,
  type IncomingQuestion,
  type ValidatedQuestion,
} from '@/lib/admin-sets';
import { shuffle } from '@/lib/quiz';
import { mcpDb, ToolError, withTransaction } from '@/lib/mcp/db';

export type ToolResult<T> = { ok: true; data: T } | { ok: false; error: string };

async function attempt<T>(fn: () => Promise<T>): Promise<ToolResult<T>> {
  try {
    return { ok: true, data: await fn() };
  } catch (err) {
    if (err instanceof ToolError) return { ok: false, error: err.message };
    console.error(
      '[mcp] tool database error:',
      err instanceof Error ? err.message : 'unknown error'
    );
    return { ok: false, error: 'Database error' };
  }
}

// ---- Question conversion ----------------------------------------------------

export interface CompactQuestion {
  category?: string;
  prompt: string;
  answer?: string;
  wrong?: string[];
  answers?: string[];
}

function questionLabel(q: CompactQuestion): string {
  const prompt = typeof q?.prompt === 'string' ? q.prompt.trim() : '';
  return prompt ? `Question "${prompt.slice(0, 60)}"` : 'Question';
}

function parseStringArray(
  raw: unknown,
  label: string,
  field: string
): { ok: true; value: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: `${label}: ${field} must be an array of strings` };
  }
  const value: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !item.trim()) {
      return { ok: false, error: `${label}: ${field} entries must be non-empty strings` };
    }
    value.push(item.trim());
  }
  return { ok: true, value };
}

function hasDuplicates(list: string[]): boolean {
  return new Set(list).size !== list.length;
}

function checkFillBlankAnswer(
  answer: string,
  label: string
): { ok: true } | { ok: false; error: string } {
  if (/\s,|,\s/.test(answer)) {
    return {
      ok: false,
      error: `${label}: fill-in-the-blank answer must not have spaces around commas`,
    };
  }
  for (const blank of answer.split(',')) {
    if (!blank.trim()) {
      return { ok: false, error: `${label}: fill-in-the-blank answer has an empty blank` };
    }
    for (const alternate of blank.split('/')) {
      if (!alternate.trim()) {
        return {
          ok: false,
          error: `${label}: fill-in-the-blank answer has an empty alternate after "/"`,
        };
      }
    }
  }
  return { ok: true };
}

export function compactQuestionToIncoming(
  q: CompactQuestion
): { incoming: IncomingQuestion } | { error: string } {
  if (!q || typeof q.prompt !== 'string' || !q.prompt.trim()) {
    return { error: 'Each question needs a prompt' };
  }
  const label = questionLabel(q);
  const prompt = q.prompt.trim();
  const category = typeof q.category === 'string' ? q.category : '';

  if (q.wrong !== undefined) {
    const wrongParsed = parseStringArray(q.wrong, label, 'wrong');
    if (!wrongParsed.ok) return { error: wrongParsed.error };
    const wrong = wrongParsed.value;

    if (q.answers !== undefined) {
      const answersParsed = parseStringArray(q.answers, label, 'answers');
      if (!answersParsed.ok) return { error: answersParsed.error };
      if (answersParsed.value.length === 0) {
        return { error: `${label}: answers must list at least one correct choice` };
      }
      if (hasDuplicates(answersParsed.value)) {
        return { error: `${label}: answers must not contain duplicates` };
      }
      const answers = answersParsed.value;
      const all = [...answers, ...wrong];
      if (hasDuplicates(all)) {
        return { error: `${label}: choices must be unique` };
      }
      return {
        incoming: {
          type: 'multiple_choice',
          category,
          prompt,
          answer: typeof q.answer === 'string' ? q.answer.trim() : '',
          choices: shuffle([...answers, ...wrong]),
          answers,
        },
      };
    }

    if (typeof q.answer !== 'string' || !q.answer.trim()) {
      return { error: `${label}: needs an answer` };
    }
    const answer = q.answer.trim();
    const choices = shuffle([answer, ...wrong]);
    if (hasDuplicates(choices)) {
      return { error: `${label}: choices must be unique` };
    }
    return {
      incoming: {
        type: 'multiple_choice',
        category,
        prompt,
        answer,
        choices,
      },
    };
  }

  // No `wrong`: fill-in-the-blank.
  if (typeof q.answer !== 'string' || !q.answer.trim()) {
    return { error: `${label}: needs an answer` };
  }
  const answer = q.answer.trim();
  const fillCheck = checkFillBlankAnswer(answer, label);
  if (!fillCheck.ok) return { error: fillCheck.error };
  return {
    incoming: { type: 'fill_blank', category, prompt, answer },
  };
}

export function prepareQuestions(
  raw: unknown
): { questions: ValidatedQuestion[] } | { error: string } {
  if (!Array.isArray(raw)) return { error: 'questions must be an array' };
  const incoming: IncomingQuestion[] = [];
  for (const item of raw) {
    const converted = compactQuestionToIncoming(item as CompactQuestion);
    if ('error' in converted) return { error: converted.error };
    incoming.push(converted.incoming);
  }
  const validated = validateQuestions(incoming);
  if ('error' in validated) return { error: validated.error };
  return { questions: validated.questions };
}

function validateFinalQuestion(incoming: IncomingQuestion): ValidatedQuestion {
  const prompt = typeof incoming.prompt === 'string' ? incoming.prompt.trim() : '';
  const label = prompt ? `Question "${prompt.slice(0, 60)}"` : 'Question';
  if (!prompt) throw new ToolError('Each question needs a prompt');
  if (incoming.type === 'fill_blank') {
    if (typeof incoming.answer !== 'string' || !incoming.answer.trim()) {
      throw new ToolError(`${label}: needs an answer`);
    }
    const fillCheck = checkFillBlankAnswer(incoming.answer.trim(), label);
    if (!fillCheck.ok) throw new ToolError(fillCheck.error);
  }
  if (incoming.type === 'multiple_choice' && Array.isArray(incoming.choices)) {
    const cleaned = incoming.choices
      .filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
      .map((c) => c.trim());
    if (hasDuplicates(cleaned)) {
      throw new ToolError(`${label}: choices must be unique`);
    }
  }
  const validated = validateQuestions([incoming]);
  if ('error' in validated) throw new ToolError(validated.error);
  return validated.questions[0];
}

function countTypes(questions: ValidatedQuestion[]) {
  let multipleChoice = 0;
  let selectMultiple = 0;
  for (const q of questions) {
    if (q.question_type !== 'multiple_choice') continue;
    if (q.answers && q.answers.length > 0) selectMultiple += 1;
    else multipleChoice += 1;
  }
  return {
    written: questions.length,
    multiple_choice: multipleChoice,
    select_multiple: selectMultiple,
  };
}

async function insertQuestions(
  client: PoolClient,
  setId: string,
  questions: ValidatedQuestion[],
  startOrder: number
) {
  let order = startOrder;
  for (const q of questions) {
    await client.query(
      `INSERT INTO questions (study_set_id, sort_order, category, prompt, answer, question_type, choices, answers)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb)`,
      [
        setId,
        order++,
        q.category,
        q.prompt,
        q.answer,
        q.question_type,
        q.choices ? JSON.stringify(q.choices) : null,
        q.answers ? JSON.stringify(q.answers) : null,
      ]
    );
  }
}

async function getSetId(client: { query: PoolClient['query'] }, slug: string, lock = false) {
  const { rows } = await client.query<{ id: string }>(
    `SELECT id FROM study_sets WHERE slug = $1 LIMIT 1${lock ? ' FOR UPDATE' : ''}`,
    [slug]
  );
  if (!rows[0]) throw new ToolError(`Set not found: ${slug}`);
  return rows[0].id;
}

// ---- 1. create_set ----------------------------------------------------------

export async function createSet(input: {
  title: string;
  subject: string;
  test_at?: string | null;
  description?: string;
  questions: CompactQuestion[];
}): Promise<
  ToolResult<{
    slug: string;
    id: string;
    counts: { written: number; multiple_choice: number; select_multiple: number };
  }>
> {
  return attempt(async () => {
    const title = (input.title ?? '').trim();
    if (!title) throw new ToolError('Title is required');
    const subjectRaw = (input.subject ?? '').trim();
    if (!subjectRaw) throw new ToolError('Subject is required');
    const slug = slugify(title);
    if (!slug) throw new ToolError('Title must contain letters or numbers');
    const testAt = parseTestAt(input.test_at);
    if (testAt === 'invalid') throw new ToolError('Invalid test_at (use YYYY-MM-DD)');
    const prepared = prepareQuestions(input.questions);
    if ('error' in prepared) throw new ToolError(prepared.error);
    const description = (input.description ?? '').trim().slice(0, 300) || undefined;

    const db = mcpDb();
    const existing = await db.query<{ slug: string }>(
      'SELECT slug FROM study_sets WHERE slug = $1 LIMIT 1',
      [slug]
    );
    if (existing.rows[0]) {
      throw new ToolError(`Slug already exists: ${existing.rows[0].slug}`);
    }

    const subjectSlug = slugify(subjectRaw);
    const foundSubject = await db.query<{ id: string }>(
      'SELECT id FROM subjects WHERE slug = $1 LIMIT 1',
      [subjectSlug]
    );
    const saved = await saveStudySet(db, {
      title,
      description,
      ...(foundSubject.rows[0] ? { subjectSlug } : { newSubject: subjectRaw }),
      testAt,
      questions: prepared.questions,
    });
    if ('error' in saved) throw new ToolError(saved.error);
    return {
      slug: saved.slug,
      id: saved.setId,
      counts: countTypes(prepared.questions),
    };
  });
}

// ---- 2. list_sets -----------------------------------------------------------

export async function listSets(): Promise<
  ToolResult<
    Array<{
      slug: string;
      title: string;
      subject: string;
      test_at: string | null;
      count: number;
    }>
  >
> {
  return attempt(async () => {
    const { rows } = await mcpDb().query<{
      slug: string;
      title: string;
      subject: string;
      test_at: string | null;
      count: number;
    }>(
      `SELECT s.slug, s.title, sub.slug AS subject, s.test_at::text AS test_at,
              count(q.id)::int AS count
       FROM study_sets s
       JOIN subjects sub ON sub.id = s.subject_id
       LEFT JOIN questions q ON q.study_set_id = s.id
       GROUP BY s.id, sub.slug, sub.sort_order
       ORDER BY sub.sort_order NULLS LAST, s.created_at, s.title`
    );
    return rows.map((r) => ({
      slug: r.slug,
      title: r.title,
      subject: r.subject,
      test_at: r.test_at,
      count: Number(r.count),
    }));
  });
}

// ---- 3. get_set -------------------------------------------------------------

export async function getSet(input: {
  slug: string;
  category?: string;
  from?: number;
  to?: number;
}): Promise<
  ToolResult<{
    slug: string;
    count: number;
    questions: Array<{
      sort_order: number;
      category: string;
      prompt: string;
      answer: string;
      choices?: string[];
      answers?: string[];
    }>;
  }>
> {
  return attempt(async () => {
    const slug = (input.slug ?? '').trim();
    if (!slug) throw new ToolError('Slug is required');
    if (input.from !== undefined && !Number.isInteger(input.from)) {
      throw new ToolError('from must be an integer');
    }
    if (input.to !== undefined && !Number.isInteger(input.to)) {
      throw new ToolError('to must be an integer');
    }
    const db = mcpDb();
    const setId = await getSetId(db, slug);
    const where = ['study_set_id = $1'];
    const params: unknown[] = [setId];
    if (input.category !== undefined) {
      params.push(input.category);
      where.push(`category = $${params.length}`);
    }
    if (input.from !== undefined) {
      params.push(input.from);
      where.push(`sort_order >= $${params.length}`);
    }
    if (input.to !== undefined) {
      params.push(input.to);
      where.push(`sort_order <= $${params.length}`);
    }
    const { rows } = await db.query<{
      sort_order: number;
      category: string;
      prompt: string;
      answer: string;
      question_type: string;
      choices: string[] | null;
      answers: string[] | null;
    }>(
      `SELECT sort_order, category, prompt, answer, question_type, choices, answers
       FROM questions
       WHERE ${where.join(' AND ')}
       ORDER BY sort_order`,
      params
    );
    const questions = rows.map((r) => {
      const row: {
        sort_order: number;
        category: string;
        prompt: string;
        answer: string;
        choices?: string[];
        answers?: string[];
      } = {
        sort_order: Number(r.sort_order),
        category: r.category,
        prompt: r.prompt,
        answer: r.answer,
      };
      if (r.question_type === 'multiple_choice' && Array.isArray(r.choices)) {
        row.choices = r.choices;
        if (Array.isArray(r.answers) && r.answers.length > 0) row.answers = r.answers;
      }
      return row;
    });
    return { slug, count: questions.length, questions };
  });
}

// ---- 4. update_set ----------------------------------------------------------

export async function updateSet(input: {
  slug: string;
  title?: string;
  subject?: string;
  test_at?: string | null;
  description?: string | null;
}): Promise<ToolResult<{ slug: string; updated: string[] }>> {
  return attempt(async () => {
    const slug = (input.slug ?? '').trim();
    if (!slug) throw new ToolError('Slug is required');
    const db = mcpDb();
    return await withTransaction(db, async (client) => {
      const setId = await getSetId(client, slug, true);
      const clauses: string[] = [];
      const params: unknown[] = [];
      const updated: string[] = [];

      if (input.title !== undefined) {
        const title = input.title.trim();
        if (!title) throw new ToolError('Title cannot be empty');
        params.push(title);
        clauses.push(`title = $${params.length}`);
        updated.push('title');
      }
      if (input.subject !== undefined) {
        const subjectSlug = slugify(input.subject.trim());
        if (!subjectSlug) throw new ToolError('Subject is required');
        const { rows } = await client.query<{ id: string }>(
          'SELECT id FROM subjects WHERE slug = $1 LIMIT 1',
          [subjectSlug]
        );
        if (!rows[0]) throw new ToolError(`Unknown subject: ${subjectSlug}`);
        params.push(rows[0].id);
        clauses.push(`subject_id = $${params.length}`);
        updated.push('subject');
      }
      if (input.test_at !== undefined) {
        const parsed = parseTestAt(input.test_at);
        if (parsed === 'invalid') throw new ToolError('Invalid test_at (use YYYY-MM-DD)');
        params.push(parsed);
        clauses.push(`test_at = $${params.length}`);
        updated.push('test_at');
      }
      if (input.description !== undefined) {
        const description =
          input.description === null
            ? null
            : input.description.trim().slice(0, 300) || null;
        params.push(description);
        clauses.push(`description = $${params.length}`);
        updated.push('description');
      }
      if (clauses.length === 0) throw new ToolError('Nothing to update');
      params.push(setId);
      clauses.push(`updated_at = now()`);
      await client.query(
        `UPDATE study_sets SET ${clauses.join(', ')} WHERE id = $${params.length}`,
        params
      );
      return { slug, updated };
    });
  });
}

// ---- 5. update_question -----------------------------------------------------

interface QuestionRow {
  id: string;
  sort_order?: number;
  category: string;
  prompt: string;
  answer: string;
  question_type: string;
  choices: string[] | null;
  answers: string[] | null;
}

export async function updateQuestion(input: {
  slug: string;
  sort_order: number;
  category?: string;
  prompt?: string;
  answer?: string;
  wrong?: string[];
  answers?: string[];
}): Promise<
  ToolResult<{
    slug: string;
    sort_order: number;
    question_type: string;
    select_multiple: boolean;
  }>
> {
  return attempt(async () => {
    const slug = (input.slug ?? '').trim();
    if (!slug) throw new ToolError('Slug is required');
    if (!Number.isInteger(input.sort_order)) {
      throw new ToolError('sort_order must be an integer');
    }
    const db = mcpDb();
    return await withTransaction(db, async (client) => {
      const setId = await getSetId(client, slug);
      const { rows } = await client.query<QuestionRow>(
        `SELECT id, category, prompt, answer, question_type, choices, answers
         FROM questions
         WHERE study_set_id = $1 AND sort_order = $2
         FOR UPDATE`,
        [setId, input.sort_order]
      );
      const existing = rows[0];
      if (!existing) {
        throw new ToolError(`No question at sort_order ${input.sort_order} in ${slug}`);
      }
      if (input.prompt !== undefined && !input.prompt.trim()) {
        throw new ToolError(
          `Question "${existing.prompt.slice(0, 60)}" (sort_order ${input.sort_order}) needs a prompt`
        );
      }
      const category =
        input.category !== undefined ? input.category : existing.category;
      const prompt = input.prompt !== undefined ? input.prompt.trim() : existing.prompt;
      const label = `Question "${prompt.slice(0, 60)}"`;
      const isExistingMc =
        existing.question_type === 'multiple_choice' &&
        Array.isArray(existing.choices) &&
        existing.choices.length > 0;
      const existingChoices = isExistingMc ? existing.choices : null;
      const existingAnswers =
        isExistingMc && Array.isArray(existing.answers) && existing.answers.length > 0
          ? existing.answers
          : null;

      let incoming: IncomingQuestion;

      if (input.wrong !== undefined) {
        const wrongParsed = parseStringArray(input.wrong, label, 'wrong');
        if (!wrongParsed.ok) throw new ToolError(wrongParsed.error);
        const wrong = wrongParsed.value;

        if (input.answers !== undefined) {
          const answersParsed = parseStringArray(input.answers, label, 'answers');
          if (!answersParsed.ok) throw new ToolError(answersParsed.error);
          if (answersParsed.value.length === 0) {
            throw new ToolError(`${label}: answers must list at least one correct choice`);
          }
          if (hasDuplicates(answersParsed.value)) {
            throw new ToolError(`${label}: answers must not contain duplicates`);
          }
          const answers = answersParsed.value;
          const all = [...answers, ...wrong];
          if (hasDuplicates(all)) throw new ToolError(`${label}: choices must be unique`);
          incoming = {
            type: 'multiple_choice',
            category,
            prompt,
            answer: input.answer ?? existing.answer,
            choices: shuffle([...answers, ...wrong]),
            answers,
          };
        } else if (existingAnswers) {
          const all = [...existingAnswers, ...wrong];
          if (hasDuplicates(all)) throw new ToolError(`${label}: choices must be unique`);
          incoming = {
            type: 'multiple_choice',
            category,
            prompt,
            answer: existing.answer,
            choices: shuffle([...existingAnswers, ...wrong]),
            answers: existingAnswers,
          };
        } else {
          const answer =
            input.answer !== undefined ? input.answer.trim() : existing.answer.trim();
          if (!answer) throw new ToolError(`${label}: needs an answer`);
          const choices = shuffle([answer, ...wrong]);
          if (hasDuplicates(choices)) throw new ToolError(`${label}: choices must be unique`);
          incoming = {
            type: 'multiple_choice',
            category,
            prompt,
            answer,
            choices,
          };
        }
      } else if (input.answers !== undefined) {
        const answersParsed = parseStringArray(input.answers, label, 'answers');
        if (!answersParsed.ok) throw new ToolError(answersParsed.error);
        if (answersParsed.value.length === 0) {
          throw new ToolError(`${label}: answers must list at least one correct choice`);
        }
        if (hasDuplicates(answersParsed.value)) {
          throw new ToolError(`${label}: answers must not contain duplicates`);
        }
        if (!existingChoices) {
          throw new ToolError(
            `${label}: pass wrong choices to turn this into a select-multiple question`
          );
        }
        incoming = {
          type: 'multiple_choice',
          category,
          prompt,
          answer: answersParsed.value.join(ANSWERS_SEPARATOR),
          choices: existingChoices,
          answers: answersParsed.value,
        };
      } else if (isExistingMc) {
        let answers = existingAnswers;
        let answer = input.answer !== undefined ? input.answer.trim() : existing.answer;
        if (answers) {
          if (input.answer !== undefined) {
            const parsed = input.answer
              .split('|')
              .map((part) => part.trim())
              .filter(Boolean);
            if (parsed.length === 0) throw new ToolError(`${label}: needs an answer`);
            if (hasDuplicates(parsed)) {
              throw new ToolError(`${label}: answers must not contain duplicates`);
            }
            answers = parsed;
          }
          answer = answers.join(ANSWERS_SEPARATOR);
        }
        incoming = {
          type: 'multiple_choice',
          category,
          prompt,
          answer,
          choices: existingChoices!,
          ...(answers ? { answers } : {}),
        };
      } else {
        const answer =
          input.answer !== undefined ? input.answer.trim() : existing.answer.trim();
        incoming = { type: 'fill_blank', category, prompt, answer };
      }

      const validated = validateFinalQuestion(incoming);
      await client.query(
        `UPDATE questions
         SET category = $1, prompt = $2, answer = $3, question_type = $4,
             choices = $5::jsonb, answers = $6::jsonb
         WHERE id = $7`,
        [
          validated.category,
          validated.prompt,
          validated.answer,
          validated.question_type,
          validated.choices ? JSON.stringify(validated.choices) : null,
          validated.answers ? JSON.stringify(validated.answers) : null,
          existing.id,
        ]
      );
      return {
        slug,
        sort_order: input.sort_order,
        question_type: validated.question_type,
        select_multiple: !!(validated.answers && validated.answers.length > 0),
      };
    });
  });
}

// ---- 6. bulk_edit -----------------------------------------------------------

export type BulkEditInput = {
  slug: string;
  op: unknown;
  from?: string;
  to?: string;
  field?: string;
  find?: string;
  replace?: string;
  category?: string;
  dry_run?: boolean;
  [key: string]: unknown;
};

function normalizeBulkEdit(input: BulkEditInput): {
  name: string;
  params: Record<string, unknown>;
} {
  const params: Record<string, unknown> = { ...input };
  const op = input.op;
  let name = '';
  if (typeof op === 'string') {
    name = op;
  } else if (op && typeof op === 'object') {
    const obj = op as Record<string, unknown>;
    if (typeof obj.op === 'string') name = obj.op;
    else if (typeof obj.type === 'string') name = obj.type;
    else if (typeof obj.name === 'string') name = obj.name;
    else if (typeof obj.kind === 'string') name = obj.kind;
    else if (obj.rename_category && typeof obj.rename_category === 'object') {
      name = 'rename_category';
    } else if (obj.find_replace && typeof obj.find_replace === 'object') {
      name = 'find_replace';
    }
    if (obj.rename_category && typeof obj.rename_category === 'object') {
      Object.assign(params, obj.rename_category as Record<string, unknown>);
    }
    if (obj.find_replace && typeof obj.find_replace === 'object') {
      Object.assign(params, obj.find_replace as Record<string, unknown>);
    }
    for (const [key, value] of Object.entries(obj)) {
      if (['op', 'type', 'name', 'kind', 'rename_category', 'find_replace'].includes(key)) {
        continue;
      }
      params[key] = value;
    }
  }
  return { name, params };
}

function buildFindReplace(
  row: QuestionRow,
  field: string,
  find: string,
  replace: string
): { incoming: IncomingQuestion } | null {
  const choices = Array.isArray(row.choices) ? row.choices : null;
  const answers =
    choices && Array.isArray(row.answers) && row.answers.length > 0 ? row.answers : null;
  const isMc = row.question_type === 'multiple_choice' && !!choices;
  const label = `Question "${row.prompt.slice(0, 60)}"`;

  if (field === 'prompt') {
    if (!row.prompt.includes(find)) return null;
    const prompt = row.prompt.replaceAll(find, replace);
    if (!prompt.trim()) {
      throw new ToolError(`${label} (sort_order ${row.sort_order}): prompt would be empty`);
    }
    return {
      incoming: {
        type: isMc ? 'multiple_choice' : 'fill_blank',
        category: row.category,
        prompt,
        answer: row.answer,
        ...(isMc
          ? { choices: choices!, ...(answers ? { answers } : {}) }
          : {}),
      },
    };
  }

  if (field === 'answer') {
    if (isMc) {
      if (answers) {
        if (!answers.some((a) => a.includes(find))) return null;
        const newAnswers = answers.map((a) => a.replaceAll(find, replace));
        return {
          incoming: {
            type: 'multiple_choice',
            category: row.category,
            prompt: row.prompt,
            answer: newAnswers.join(ANSWERS_SEPARATOR),
            choices: choices!,
            answers: newAnswers,
          },
        };
      }
      if (!row.answer.includes(find)) return null;
      return {
        incoming: {
          type: 'multiple_choice',
          category: row.category,
          prompt: row.prompt,
          answer: row.answer.replaceAll(find, replace),
          choices: choices!,
        },
      };
    }
    if (!row.answer.includes(find)) return null;
    return {
      incoming: {
        type: 'fill_blank',
        category: row.category,
        prompt: row.prompt,
        answer: row.answer.replaceAll(find, replace),
      },
    };
  }

  if (field === 'choices') {
    if (!isMc || !choices) return null;
    const newChoices = choices.map((c) => c.replaceAll(find, replace));
    if (newChoices.every((c, i) => c === choices[i])) return null;
    if (answers) {
      const newAnswers = answers.map((a) => {
        const idx = choices.indexOf(a);
        if (idx < 0) {
          throw new ToolError(`${label}: answer is not one of its choices`);
        }
        return newChoices[idx];
      });
      return {
        incoming: {
          type: 'multiple_choice',
          category: row.category,
          prompt: row.prompt,
          answer: newAnswers.join(ANSWERS_SEPARATOR),
          choices: newChoices,
          answers: newAnswers,
        },
      };
    }
    const idx = choices.indexOf(row.answer);
    if (idx < 0) {
      throw new ToolError(`${label}: answer is not one of its choices`);
    }
    return {
      incoming: {
        type: 'multiple_choice',
        category: row.category,
        prompt: row.prompt,
        answer: newChoices[idx],
        choices: newChoices,
      },
    };
  }

  return null;
}

export async function bulkEdit(
  input: BulkEditInput
): Promise<ToolResult<{ slug: string; op: string; [key: string]: unknown }>> {
  return attempt(async () => {
    const slug = (input.slug ?? '').trim();
    if (!slug) throw new ToolError('Slug is required');
    const { name, params } = normalizeBulkEdit(input);
    const db = mcpDb();

    if (name === 'rename_category') {
      const from = typeof params.from === 'string' ? params.from.trim() : '';
      const to = typeof params.to === 'string' ? params.to.trim().slice(0, 80) : '';
      if (!from || !to) throw new ToolError('rename_category needs from and to');
      return await withTransaction(db, async (client) => {
        const setId = await getSetId(client, slug);
        const result = await client.query(
          'UPDATE questions SET category = $1 WHERE study_set_id = $2 AND category = $3',
          [to, setId, from]
        );
        return { slug, op: name, updated: result.rowCount ?? 0 };
      });
    }

    if (name === 'find_replace') {
      const field = typeof params.field === 'string' ? params.field : '';
      if (!['prompt', 'answer', 'choices'].includes(field)) {
        throw new ToolError('find_replace field must be prompt, answer, or choices');
      }
      if (typeof params.find !== 'string' || params.find.length === 0) {
        throw new ToolError('find_replace needs a non-empty find string');
      }
      if (typeof params.replace !== 'string') {
        throw new ToolError('find_replace needs replace (may be an empty string)');
      }
      const find = params.find;
      const replace = params.replace;
      const category =
        typeof params.category === 'string' && params.category.trim()
          ? params.category.trim()
          : null;
      const dryRun = params.dry_run === true;

      return await withTransaction(db, async (client) => {
        const setId = await getSetId(client, slug);
        const queryParams: unknown[] = [setId];
        let sql = `SELECT id, sort_order, category, prompt, answer, question_type, choices, answers
                   FROM questions
                   WHERE study_set_id = $1`;
        if (category) {
          queryParams.push(category);
          sql += ' AND category = $2';
        }
        sql += ' ORDER BY sort_order FOR UPDATE';
        const { rows } = await client.query<QuestionRow>(sql, queryParams);
        const updates: Array<{
          id: string;
          sort_order: number;
          validated: ValidatedQuestion;
        }> = [];
        for (const row of rows) {
          const built = buildFindReplace(row, field, find, replace);
          if (!built) continue;
          const validated = validateFinalQuestion(built.incoming);
          updates.push({ id: row.id, sort_order: Number(row.sort_order), validated });
        }
        if (dryRun) {
          return {
            slug,
            op: name,
            field,
            changed: updates.length,
            dry_run: true,
            sort_orders: updates.map((u) => u.sort_order),
          };
        }
        for (const update of updates) {
          await client.query(
            `UPDATE questions
             SET category = $1, prompt = $2, answer = $3, question_type = $4,
                 choices = $5::jsonb, answers = $6::jsonb
             WHERE id = $7`,
            [
              update.validated.category,
              update.validated.prompt,
              update.validated.answer,
              update.validated.question_type,
              update.validated.choices ? JSON.stringify(update.validated.choices) : null,
              update.validated.answers ? JSON.stringify(update.validated.answers) : null,
              update.id,
            ]
          );
        }
        return { slug, op: name, field, changed: updates.length };
      });
    }

    throw new ToolError(`Unknown bulk_edit op: ${name || '(missing)'}`);
  });
}

// ---- 7. add_questions -------------------------------------------------------

const SORT_OFFSET = 100000;

export async function addQuestions(input: {
  slug: string;
  at?: number;
  questions: CompactQuestion[];
}): Promise<ToolResult<{ slug: string; added: number; count: number }>> {
  return attempt(async () => {
    const slug = (input.slug ?? '').trim();
    if (!slug) throw new ToolError('Slug is required');
    const prepared = prepareQuestions(input.questions);
    if ('error' in prepared) throw new ToolError(prepared.error);
    const db = mcpDb();

    return await withTransaction(db, async (client) => {
      const setId = await getSetId(client, slug);
      const { rows } = await client.query<{ id: string; sort_order: number }>(
        `SELECT id, sort_order
         FROM questions
         WHERE study_set_id = $1
         ORDER BY sort_order
         FOR UPDATE`,
        [setId]
      );
      const existingCount = rows.length;
      const at = input.at === undefined ? existingCount : input.at;
      if (!Number.isInteger(at) || at < 0 || at > existingCount) {
        throw new ToolError(`Insert position must be an integer from 0 to ${existingCount}`);
      }
      const adding = prepared.questions.length;

      // Move every existing row out of the way first, then renumber.
      await client.query(
        'UPDATE questions SET sort_order = sort_order + $2 WHERE study_set_id = $1',
        [setId, SORT_OFFSET]
      );
      await client.query(
        `WITH ranked AS (
           SELECT id, row_number() OVER (ORDER BY sort_order) - 1 AS idx
           FROM questions
           WHERE study_set_id = $1
         )
         UPDATE questions q
         SET sort_order = CASE WHEN ranked.idx < $2 THEN ranked.idx ELSE ranked.idx + $3 END
         FROM ranked
         WHERE q.id = ranked.id`,
        [setId, at, adding]
      );
      await insertQuestions(client, setId, prepared.questions, at);
      return { slug, added: adding, count: existingCount + adding };
    });
  });
}

// ---- 8. delete_questions ----------------------------------------------------

export async function deleteQuestions(input: {
  slug: string;
  sort_orders: number[];
}): Promise<ToolResult<{ slug: string; deleted: number; count: number }>> {
  return attempt(async () => {
    const slug = (input.slug ?? '').trim();
    if (!slug) throw new ToolError('Slug is required');
    if (!Array.isArray(input.sort_orders) || input.sort_orders.length === 0) {
      throw new ToolError('sort_orders must be a non-empty array of integers');
    }
    const orders = [...new Set(input.sort_orders)];
    if (orders.some((n) => !Number.isInteger(n) || n < 0)) {
      throw new ToolError('sort_orders must contain non-negative integers');
    }
    const db = mcpDb();

    return await withTransaction(db, async (client) => {
      const setId = await getSetId(client, slug);
      const { rows } = await client.query<{ sort_order: number }>(
        `SELECT sort_order
         FROM questions
         WHERE study_set_id = $1
         ORDER BY sort_order
         FOR UPDATE`,
        [setId]
      );
      const existingOrders = new Set(rows.map((r) => Number(r.sort_order)));
      const toDelete = orders.filter((n) => existingOrders.has(n));
      if (toDelete.length === 0) {
        throw new ToolError(`No questions found at those sort_orders in ${slug}`);
      }
      const removed = await client.query(
        'DELETE FROM questions WHERE study_set_id = $1 AND sort_order = ANY($2::int[])',
        [setId, toDelete]
      );
      const deleted = removed.rowCount ?? 0;

      // Move remaining rows to a temporary offset, then renumber from 0.
      await client.query(
        'UPDATE questions SET sort_order = sort_order + $2 WHERE study_set_id = $1',
        [setId, SORT_OFFSET]
      );
      await client.query(
        `WITH ranked AS (
           SELECT id, row_number() OVER (ORDER BY sort_order) - 1 AS idx
           FROM questions
           WHERE study_set_id = $1
         )
         UPDATE questions q
         SET sort_order = ranked.idx
         FROM ranked
         WHERE q.id = ranked.id`,
        [setId]
      );
      return { slug, deleted, count: rows.length - deleted };
    });
  });
}

// ---- MCP tool registration --------------------------------------------------

const compactQuestionSchema = z.object({
  category: z.string().optional().describe('Category label'),
  prompt: z.string().describe('Question text'),
  answer: z
    .string()
    .optional()
    .describe('Answer; for fill_blank use commas between blanks and / between alternates'),
  wrong: z.array(z.string()).optional().describe('Wrong choices (makes it multiple choice)'),
  answers: z
    .array(z.string())
    .optional()
    .describe('All correct choices for select-multiple (requires wrong)'),
});

function toolText(data: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data) }] };
}

function toolError(message: string) {
  return { content: [{ type: 'text' as const, text: message }], isError: true };
}

export function registerTools(server: McpServer): void {
  const wrap =
    (handler: (args: Record<string, unknown>) => Promise<ToolResult<unknown>>) =>
    async (args: Record<string, unknown>) => {
      try {
        const result = await handler(args);
        return result.ok ? toolText(result.data) : toolError(result.error);
      } catch (err) {
        console.error(
          '[mcp] tool handler failed:',
          err instanceof Error ? err.message : 'unknown error'
        );
        return toolError('Server error');
      }
    };

  server.registerTool(
    'create_set',
    {
      title: 'Create study set',
      description:
        'Create a study set. Each question: wrong present -> multiple choice; wrong + answers -> select-multiple; wrong absent -> fill_blank. Returns slug, id, and counts.',
      inputSchema: {
        title: z.string(),
        subject: z.string().describe('Subject slug (created if missing)'),
        test_at: z.string().nullable().optional().describe('YYYY-MM-DD'),
        description: z.string().optional(),
        questions: z.array(compactQuestionSchema).min(1),
      },
    },
    wrap((args) =>
      createSet({
        title: args.title as string,
        subject: args.subject as string,
        test_at: (args.test_at as string | null | undefined) ?? undefined,
        description: args.description as string | undefined,
        questions: args.questions as CompactQuestion[],
      })
    )
  );

  server.registerTool(
    'list_sets',
    {
      title: 'List study sets',
      description: 'List study sets with slug, title, subject, test_at, and question count.',
      inputSchema: {},
    },
    wrap(() => listSets())
  );

  server.registerTool(
    'get_set',
    {
      title: 'Get study set questions',
      description: 'Get compact question rows for a set, optionally filtered by category and sort_order range.',
      inputSchema: {
        slug: z.string(),
        category: z.string().optional(),
        from: z.number().int().optional(),
        to: z.number().int().optional(),
      },
    },
    wrap((args) =>
      getSet({
        slug: args.slug as string,
        category: args.category as string | undefined,
        from: args.from as number | undefined,
        to: args.to as number | undefined,
      })
    )
  );

  server.registerTool(
    'update_set',
    {
      title: 'Update study set details',
      description: 'Update title, subject slug, test_at, or description of a set.',
      inputSchema: {
        slug: z.string(),
        title: z.string().optional(),
        subject: z.string().optional(),
        test_at: z.string().nullable().optional(),
        description: z.string().nullable().optional(),
      },
    },
    wrap((args) =>
      updateSet({
        slug: args.slug as string,
        title: args.title as string | undefined,
        subject: args.subject as string | undefined,
        test_at: args.test_at as string | null | undefined,
        description: args.description as string | null | undefined,
      })
    )
  );

  server.registerTool(
    'update_question',
    {
      title: 'Update one question',
      description:
        'Update one question by sort_order. Pass wrong to set wrong choices, answers for select-multiple. Re-validated before writing.',
      inputSchema: {
        slug: z.string(),
        sort_order: z.number().int(),
        category: z.string().optional(),
        prompt: z.string().optional(),
        answer: z.string().optional(),
        wrong: z.array(z.string()).optional(),
        answers: z.array(z.string()).optional(),
      },
    },
    wrap((args) =>
      updateQuestion({
        slug: args.slug as string,
        sort_order: args.sort_order as number,
        category: args.category as string | undefined,
        prompt: args.prompt as string | undefined,
        answer: args.answer as string | undefined,
        wrong: args.wrong as string[] | undefined,
        answers: args.answers as string[] | undefined,
      })
    )
  );

  server.registerTool(
    'bulk_edit',
    {
      title: 'Bulk edit a study set',
      description:
        'op is "rename_category" ({from,to}) or "find_replace" ({field:"prompt"|"answer"|"choices",find,replace,category?,dry_run?}). Fields may be inside op or top-level.',
      inputSchema: {
        slug: z.string(),
        op: z.union([
          z.enum(['rename_category', 'find_replace']),
          z
            .object({
              op: z.string().optional(),
              type: z.string().optional(),
              name: z.string().optional(),
              from: z.string().optional(),
              to: z.string().optional(),
              field: z.enum(['prompt', 'answer', 'choices']).optional(),
              find: z.string().optional(),
              replace: z.string().optional(),
              category: z.string().optional(),
              dry_run: z.boolean().optional(),
            })
            .passthrough(),
        ]),
        from: z.string().optional(),
        to: z.string().optional(),
        field: z.enum(['prompt', 'answer', 'choices']).optional(),
        find: z.string().optional(),
        replace: z.string().optional(),
        category: z.string().optional(),
        dry_run: z.boolean().optional(),
      },
    },
    wrap((args) => bulkEdit(args as BulkEditInput))
  );

  server.registerTool(
    'add_questions',
    {
      title: 'Add questions',
      description:
        'Insert questions at position at (default end). Existing questions shift and stay gap-free.',
      inputSchema: {
        slug: z.string(),
        at: z.number().int().optional(),
        questions: z.array(compactQuestionSchema).min(1),
      },
    },
    wrap((args) =>
      addQuestions({
        slug: args.slug as string,
        at: args.at as number | undefined,
        questions: args.questions as CompactQuestion[],
      })
    )
  );

  server.registerTool(
    'delete_questions',
    {
      title: 'Delete questions',
      description: 'Delete questions at the given sort_orders and renumber the rest gap-free.',
      inputSchema: {
        slug: z.string(),
        sort_orders: z.array(z.number().int()).min(1),
      },
    },
    wrap((args) =>
      deleteQuestions({
        slug: args.slug as string,
        sort_orders: args.sort_orders as number[],
      })
    )
  );
}
