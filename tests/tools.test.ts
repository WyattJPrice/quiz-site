import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createTestDb, type TestDb } from './helpers';
import { setMcpDb } from '@/lib/mcp/db';
import {
  addQuestions,
  bulkEdit,
  createSet,
  deleteQuestions,
  getSet,
  listSets,
  updateQuestion,
  updateSet,
  type CompactQuestion,
} from '@/lib/mcp/tools';

let db: TestDb;

beforeEach(async () => {
  db = await createTestDb();
});

afterEach(async () => {
  await db.pg.close();
  setMcpDb(null);
});

function must<T extends { ok: boolean }>(
  result: T
): asserts result is Extract<T, { ok: true }> {
  if (!result.ok) assert.fail(`tool failed: ${(result as unknown as { error: string }).error}`);
}

function errText(result: { ok: boolean; error?: string }): string {
  assert.equal(result.ok, false);
  return result.error ?? '';
}

async function makeSet(
  title: string,
  questions: CompactQuestion[],
  subject = 'bio'
) {
  const result = await createSet({ title, subject, questions });
  must(result);
  return result.data;
}

test('create_set builds MC, select-multiple, and fill_blank rows and counts them', async () => {
  const result = await createSet({
    title: 'Cells',
    subject: 'bio',
    test_at: '2026-12-20',
    questions: [
      {
        category: 'Cell',
        prompt: 'Which is the powerhouse?',
        answer: 'mitochondria',
        wrong: ['ribosome', 'nucleus'],
      },
      {
        category: 'Cell',
        prompt: 'Which are organelles?',
        answer: 'ignored input',
        answers: ['nucleus', 'mitochondria'],
        wrong: ['electron'],
      },
      {
        category: 'Cell',
        prompt: 'The ___ and ___ use ___.',
        answer: 'malar/zygomatic,moist,shell',
      },
    ],
  });
  must(result);
  assert.equal(result.data.slug, 'cells');
  assert.deepEqual(result.data.counts, {
    written: 3,
    multiple_choice: 1,
    select_multiple: 1,
  });

  const subjects = await db.query<{ name: string; slug: string; sort_order: number }>(
    'SELECT name, slug, sort_order FROM subjects'
  );
  assert.equal(subjects.rows.length, 1);
  assert.equal(subjects.rows[0].slug, 'bio');
  assert.equal(subjects.rows[0].sort_order, 1);

  const set = await db.query<{ test_at: string; title: string }>(
    'SELECT title, test_at::text AS test_at FROM study_sets WHERE slug = $1',
    ['cells']
  );
  assert.equal(set.rows[0].title, 'Cells');
  assert.equal(set.rows[0].test_at, '2026-12-20');

  const rows = await db.query<{
    sort_order: number;
    answer: string;
    question_type: string;
    choices: string[] | null;
    answers: string[] | null;
  }>(
    'SELECT sort_order, answer, question_type, choices, answers FROM questions ORDER BY sort_order'
  );
  assert.equal(rows.rows.length, 3);

  const mc = rows.rows[0];
  assert.equal(mc.sort_order, 0);
  assert.equal(mc.question_type, 'multiple_choice');
  assert.equal(mc.answer, 'mitochondria');
  assert.equal(mc.answers, null);
  assert.deepEqual([...(mc.choices ?? [])].sort(), ['mitochondria', 'nucleus', 'ribosome']);

  const sm = rows.rows[1];
  assert.equal(sm.question_type, 'multiple_choice');
  assert.equal(sm.answer, 'nucleus | mitochondria');
  assert.deepEqual(sm.answers, ['nucleus', 'mitochondria']);
  assert.deepEqual([...(sm.choices ?? [])].sort(), ['electron', 'mitochondria', 'nucleus']);

  const fill = rows.rows[2];
  assert.equal(fill.question_type, 'fill_blank');
  assert.equal(fill.answer, 'malar/zygomatic,moist,shell');
  assert.equal(fill.choices, null);
  assert.equal(fill.answers, null);
});

test('create_set refuses an existing slug and returns that slug', async () => {
  await makeSet('Cells', [{ prompt: 'Q', answer: 'a' }]);
  const again = await createSet({
    title: 'Cells',
    subject: 'bio',
    questions: [{ prompt: 'Another', answer: 'b' }],
  });
  const error = errText(again);
  assert.match(error, /cells/);
  const sets = await db.query('SELECT id FROM study_sets');
  assert.equal(sets.rows.length, 1);
});

test('create_set creates subjects with max(sort_order)+1', async () => {
  await makeSet('Set A', [{ prompt: 'Q', answer: 'a' }], 'bio');
  await makeSet('Set B', [{ prompt: 'Q', answer: 'a' }], 'chem');
  await makeSet('Set C', [{ prompt: 'Q', answer: 'a' }], 'bio');
  const subjects = await db.query<{ slug: string; sort_order: number }>(
    'SELECT slug, sort_order FROM subjects ORDER BY sort_order'
  );
  assert.deepEqual(subjects.rows, [
    { slug: 'bio', sort_order: 1 },
    { slug: 'chem', sort_order: 2 },
  ]);
});

test('validation failures name the question and write nothing', async () => {
  const missing = await createSet({
    title: 'Bad',
    subject: 'bio',
    questions: [
      { prompt: 'Good question', answer: 'ok' },
      { prompt: 'Broken question', answer: '' },
    ],
  });
  const error = errText(missing);
  assert.match(error, /Broken question/);
  assert.match(error, /needs an answer/);
  assert.equal((await db.query('SELECT id FROM study_sets')).rows.length, 0);
  assert.equal((await db.query('SELECT id FROM subjects')).rows.length, 0);

  const spaced = await createSet({
    title: 'Bad comma',
    subject: 'bio',
    questions: [{ prompt: 'Two blanks here', answer: 'one, two' }],
  });
  assert.match(errText(spaced), /Two blanks here/);
  assert.match(errText(spaced), /spaces around commas/);

  const emptyAlt = await createSet({
    title: 'Bad slash',
    subject: 'bio',
    questions: [{ prompt: 'Alternate blank', answer: 'one/' }],
  });
  assert.match(errText(emptyAlt), /Alternate blank/);

  const dupAnswers = await createSet({
    title: 'Dup answers',
    subject: 'bio',
    questions: [
      { prompt: 'Pick both', answer: 'A', answers: ['A', 'A'], wrong: ['B'] },
    ],
  });
  assert.match(errText(dupAnswers), /Pick both/);
  assert.match(errText(dupAnswers), /duplicates/);

  const dupChoices = await createSet({
    title: 'Dup choices',
    subject: 'bio',
    questions: [{ prompt: 'MC duplicate', answer: 'A', wrong: ['A', 'B'] }],
  });
  assert.match(errText(dupChoices), /MC duplicate/);
  assert.match(errText(dupChoices), /unique/);
});

test('MC answer must match a choice (enforced on update_question)', async () => {
  await makeSet('MC set', [
    {
      category: 'Cat',
      prompt: 'Which is correct?',
      answer: 'A',
      wrong: ['B', 'C'],
    },
  ]);
  const bad = await updateQuestion({ slug: 'mc-set', sort_order: 0, answer: 'Not a choice' });
  const error = errText(bad);
  assert.match(error, /Which is correct/);
  assert.match(error, /choices/);
  const row = await db.query<{ answer: string }>('SELECT answer FROM questions');
  assert.equal(row.rows[0].answer, 'A');
});

test('select-multiple answer is derived and update_question can convert plain MC', async () => {
  await makeSet('Pick set', [
    { category: 'Cat', prompt: 'Pick both', answer: 'A', wrong: ['B', 'C'] },
  ]);
  const updated = await updateQuestion({
    slug: 'pick-set',
    sort_order: 0,
    answers: ['A', 'B'],
  });
  must(updated);
  assert.equal(updated.data.select_multiple, true);
  assert.equal(updated.data.question_type, 'multiple_choice');
  const row = await db.query<{ answer: string; answers: string[]; choices: string[] }>(
    'SELECT answer, answers, choices FROM questions'
  );
  assert.equal(row.rows[0].answer, 'A | B');
  assert.deepEqual(row.rows[0].answers, ['A', 'B']);
  assert.deepEqual([...row.rows[0].choices].sort(), ['A', 'B', 'C']);

  const notInChoices = await updateQuestion({
    slug: 'pick-set',
    sort_order: 0,
    answers: ['A', 'Z'],
  });
  const error = errText(notInChoices);
  assert.match(error, /Pick both/);
});

test('fill_blank comma and slash answers are preserved', async () => {
  await makeSet('Fill set', [
    { category: 'C', prompt: 'One ___ here', answer: 'gray/grey' },
    { category: 'C', prompt: '___ and ___', answer: 'a,b/c' },
  ]);
  const res = await getSet({ slug: 'fill-set' });
  must(res);
  assert.equal(res.data.questions[0].answer, 'gray/grey');
  assert.equal(res.data.questions[1].answer, 'a,b/c');
  assert.equal(res.data.questions[0].choices, undefined);
});

test('list_sets and get_set filters return compact rows', async () => {
  await makeSet('Lists', [
    { category: 'Cat1', prompt: 'P0', answer: 'A0', wrong: ['X', 'Y'] },
    { category: 'Cat2', prompt: 'P1', answer: 'A1' },
    { category: 'Cat1', prompt: 'P2', answer: 'A2' },
  ]);
  const list = await listSets();
  must(list);
  assert.equal(list.data.length, 1);
  assert.deepEqual(list.data[0], {
    slug: 'lists',
    title: 'Lists',
    subject: 'bio',
    test_at: null,
    count: 3,
  });

  const all = await getSet({ slug: 'lists' });
  must(all);
  assert.equal(all.data.count, 3);
  assert.deepEqual(all.data.questions.map((q) => q.sort_order), [0, 1, 2]);
  assert.ok(Array.isArray(all.data.questions[0].choices));
  assert.equal(all.data.questions[1].choices, undefined);

  const byCat = await getSet({ slug: 'lists', category: 'Cat1' });
  must(byCat);
  assert.deepEqual(byCat.data.questions.map((q) => q.sort_order), [0, 2]);

  const range = await getSet({ slug: 'lists', from: 1, to: 2 });
  must(range);
  assert.deepEqual(range.data.questions.map((q) => q.sort_order), [1, 2]);
  assert.deepEqual(range.data.questions.map((q) => q.prompt), ['P1', 'P2']);
});

test('update_set updates fields and rejects bad dates or unknown subjects', async () => {
  await makeSet('Update me', [{ prompt: 'Q', answer: 'a' }]);
  await makeSet('Second', [{ prompt: 'Q', answer: 'a' }]);
  const badDate = await updateSet({ slug: 'update-me', test_at: '12/20/2026' });
  assert.match(errText(badDate), /test_at/);
  const badSubject = await updateSet({ slug: 'update-me', subject: 'nope' });
  assert.match(errText(badSubject), /Unknown subject/);

  const ok = await updateSet({
    slug: 'update-me',
    title: 'Updated title',
    test_at: '2027-01-05',
    description: 'New description',
  });
  must(ok);
  assert.deepEqual(ok.data.updated, ['title', 'test_at', 'description']);
  const row = await db.query<{
    title: string;
    description: string;
    test_at: string;
  }>(
    'SELECT title, description, test_at::text AS test_at FROM study_sets WHERE slug = $1',
    ['update-me']
  );
  assert.equal(row.rows[0].title, 'Updated title');
  assert.equal(row.rows[0].description, 'New description');
  assert.equal(row.rows[0].test_at, '2027-01-05');

  const cleared = await updateSet({ slug: 'update-me', test_at: null });
  must(cleared);
  const after = await db.query<{ test_at: string | null }>(
    'SELECT test_at::text AS test_at FROM study_sets WHERE slug = $1',
    ['update-me']
  );
  assert.equal(after.rows[0].test_at, null);

  const switchSubject = await updateSet({ slug: 'update-me', subject: 'bio' });
  must(switchSubject);
});

test('update_question updates only one row without changing ids or order', async () => {
  await makeSet('Targeted', [
    { category: 'A', prompt: 'P0', answer: 'A0' },
    { category: 'A', prompt: 'P1', answer: 'A1' },
    { category: 'B', prompt: 'P2', answer: 'A2' },
  ]);
  const before = await db.query<{ id: string; sort_order: number }>(
    'SELECT id, sort_order FROM questions ORDER BY sort_order'
  );
  const res = await updateQuestion({
    slug: 'targeted',
    sort_order: 1,
    category: 'Changed',
    prompt: 'P1 changed',
    answer: 'A1 changed',
  });
  must(res);
  const after = await db.query<{
    id: string;
    sort_order: number;
    category: string;
    prompt: string;
    answer: string;
  }>('SELECT id, sort_order, category, prompt, answer FROM questions ORDER BY sort_order');
  assert.deepEqual(
    after.rows.map((r) => r.id),
    before.rows.map((r) => r.id)
  );
  assert.deepEqual(
    after.rows.map((r) => r.sort_order),
    [0, 1, 2]
  );
  assert.equal(after.rows[0].prompt, 'P0');
  assert.equal(after.rows[1].prompt, 'P1 changed');
  assert.equal(after.rows[1].category, 'Changed');
  assert.equal(after.rows[1].answer, 'A1 changed');
  assert.equal(after.rows[2].prompt, 'P2');

  // Convert a fill row to multiple choice with wrong choices.
  const toMc = await updateQuestion({
    slug: 'targeted',
    sort_order: 0,
    wrong: ['X', 'Y'],
  });
  must(toMc);
  const row0 = await db.query<{
    question_type: string;
    answer: string;
    choices: string[];
  }>('SELECT question_type, answer, choices FROM questions WHERE sort_order = 0');
  assert.equal(row0.rows[0].question_type, 'multiple_choice');
  assert.equal(row0.rows[0].answer, 'A0');
  assert.deepEqual([...row0.rows[0].choices].sort(), ['A0', 'X', 'Y']);
});

test('bulk_edit rename_category updates matching rows only', async () => {
  await makeSet('Rename', [
    { category: 'Old', prompt: 'P0', answer: 'a' },
    { category: 'Other', prompt: 'P1', answer: 'b' },
    { category: 'Old', prompt: 'P2', answer: 'c' },
  ]);
  const res = await bulkEdit({ slug: 'rename', op: 'rename_category', from: 'Old', to: 'New' });
  must(res);
  assert.equal(res.data.updated, 2);
  const rows = await db.query<{ category: string }>(
    'SELECT category FROM questions ORDER BY sort_order'
  );
  assert.deepEqual(rows.rows.map((r) => r.category), ['New', 'Other', 'New']);

  // Nested op object form.
  const nested = await bulkEdit({
    slug: 'rename',
    op: { op: 'rename_category', from: 'Other', to: 'Third' },
  });
  must(nested);
  assert.equal(nested.data.updated, 1);
});

test('bulk_edit find_replace on prompt, answer, and choices keeps rows consistent', async () => {
  await makeSet('Replace', [
    {
      category: 'Cell',
      prompt: 'Mitochondria is the powerhouse',
      answer: 'mitochondria',
      wrong: ['nucleus', 'ribosome'],
    },
    {
      category: 'Cell',
      prompt: 'Pick organelles',
      answer: 'nucleus | mitochondria',
      answers: ['nucleus', 'mitochondria'],
      wrong: ['ribosome'],
    },
    {
      category: 'Other',
      prompt: 'The shell is outer',
      answer: 'shell/covering',
    },
  ]);

  const dry = await bulkEdit({
    slug: 'replace',
    op: { op: 'find_replace', field: 'prompt', find: 'organelles', replace: 'parts', dry_run: true },
  });
  must(dry);
  assert.equal(dry.data.changed, 1);
  assert.deepEqual(dry.data.sort_orders, [1]);
  const prompt1 = await db.query<{ prompt: string }>(
    'SELECT prompt FROM questions WHERE sort_order = 1'
  );
  assert.equal(prompt1.rows[0].prompt, 'Pick organelles');

  const promptReplace = await bulkEdit({
    slug: 'replace',
    op: { op: 'find_replace', field: 'prompt', find: 'Mitochondria', replace: 'Mito' },
  });
  must(promptReplace);
  assert.equal(promptReplace.data.changed, 1);

  // Replace a choice that is the plain-MC answer.
  const choiceAnswer = await bulkEdit({
    slug: 'replace',
    op: { op: 'find_replace', field: 'choices', find: 'mitochondria', replace: 'Mito' },
  });
  must(choiceAnswer);
  assert.equal(choiceAnswer.data.changed, 2);
  const q0 = await db.query<{ answer: string; choices: string[] }>(
    'SELECT answer, choices FROM questions WHERE sort_order = 0'
  );
  assert.equal(q0.rows[0].answer, 'Mito');
  assert.ok(q0.rows[0].choices.includes('Mito'));
  assert.ok(!q0.rows[0].choices.includes('mitochondria'));
  const q1 = await db.query<{ answer: string; answers: string[]; choices: string[] }>(
    'SELECT answer, answers, choices FROM questions WHERE sort_order = 1'
  );
  assert.deepEqual(q1.rows[0].answers, ['nucleus', 'Mito']);
  assert.equal(q1.rows[0].answer, 'nucleus | Mito');
  assert.ok(q1.rows[0].choices.includes('Mito'));

  // Replace a choice that is a wrong option: answer stays the same.
  const wrongChoice = await bulkEdit({
    slug: 'replace',
    op: { op: 'find_replace', field: 'choices', find: 'ribosome', replace: 'ribo', category: 'Cell' },
  });
  must(wrongChoice);
  assert.equal(wrongChoice.data.changed, 2);
  const q0b = await db.query<{ answer: string; choices: string[] }>(
    'SELECT answer, choices FROM questions WHERE sort_order = 0'
  );
  assert.equal(q0b.rows[0].answer, 'Mito');
  assert.ok(q0b.rows[0].choices.includes('ribo'));

  // Category filter skips the fill-blank row.
  const filtered = await bulkEdit({
    slug: 'replace',
    op: { op: 'find_replace', field: 'answer', find: 'shell', replace: 'eggshell', category: 'Other' },
  });
  must(filtered);
  assert.equal(filtered.data.changed, 1);
  const q2 = await db.query<{ answer: string }>(
    'SELECT answer FROM questions WHERE sort_order = 2'
  );
  assert.equal(q2.rows[0].answer, 'eggshell/covering');
});

test('bulk_edit re-validates every changed row and writes nothing on failure', async () => {
  await makeSet('Atomic', [
    { category: 'C', prompt: 'Fill Q', answer: 'A' },
    { category: 'C', prompt: 'MC Q', answer: 'A', wrong: ['B', 'C'] },
  ]);
  const res = await bulkEdit({
    slug: 'atomic',
    op: { op: 'find_replace', field: 'answer', find: 'A', replace: 'Z' },
  });
  const error = errText(res);
  assert.match(error, /MC Q/);
  const rows = await db.query<{ sort_order: number; answer: string }>(
    'SELECT sort_order, answer FROM questions ORDER BY sort_order'
  );
  assert.equal(rows.rows[0].answer, 'A');
  assert.equal(rows.rows[1].answer, 'A');
});

test('add_questions inserts in the middle and keeps sort_order gap-free', async () => {
  await makeSet('Adds', [
    { prompt: 'P0', answer: 'a' },
    { prompt: 'P1', answer: 'b' },
    { prompt: 'P2', answer: 'c' },
  ]);
  const added = await addQuestions({
    slug: 'adds',
    at: 1,
    questions: [
      { prompt: 'N1', answer: 'd' },
      { prompt: 'N2', answer: 'e' },
    ],
  });
  must(added);
  assert.deepEqual(added.data, { slug: 'adds', added: 2, count: 5 });
  const res = await getSet({ slug: 'adds' });
  must(res);
  assert.deepEqual(res.data.questions.map((q) => q.sort_order), [0, 1, 2, 3, 4]);
  assert.deepEqual(
    res.data.questions.map((q) => q.prompt),
    ['P0', 'N1', 'N2', 'P1', 'P2']
  );
  const max = await db.query<{ max: number; count: number }>(
    'SELECT max(sort_order)::int AS max, count(*)::int AS count FROM questions'
  );
  assert.equal(max.rows[0].max, 4);
  assert.equal(max.rows[0].count, 5);

  const appended = await addQuestions({
    slug: 'adds',
    questions: [{ prompt: 'N3', answer: 'f' }],
  });
  must(appended);
  assert.equal(appended.data.count, 6);

  const badAt = await addQuestions({
    slug: 'adds',
    at: 99,
    questions: [{ prompt: 'Never', answer: 'z' }],
  });
  assert.match(errText(badAt), /Insert position/);
  const countAfterBad = await db.query<{ count: number }>('SELECT count(*)::int AS count FROM questions');
  assert.equal(countAfterBad.rows[0].count, 6);

  const badQuestion = await addQuestions({
    slug: 'adds',
    at: 0,
    questions: [
      { prompt: 'Valid', answer: 'x' },
      { prompt: 'Invalid MC', answer: 'nope', wrong: ['A', 'A'] },
    ],
  });
  assert.match(errText(badQuestion), /Invalid MC/);
  const countAfterInvalid = await db.query<{ count: number }>('SELECT count(*)::int AS count FROM questions');
  assert.equal(countAfterInvalid.rows[0].count, 6);
});

test('delete_questions removes rows and renumbers gap-free', async () => {
  await makeSet('Deletes', [
    { prompt: 'P0', answer: 'a' },
    { prompt: 'P1', answer: 'b' },
    { prompt: 'P2', answer: 'c' },
    { prompt: 'P3', answer: 'd' },
    { prompt: 'P4', answer: 'e' },
  ]);
  const res = await deleteQuestions({ slug: 'deletes', sort_orders: [1, 3] });
  must(res);
  assert.deepEqual(res.data, { slug: 'deletes', deleted: 2, count: 3 });
  const after = await getSet({ slug: 'deletes' });
  must(after);
  assert.deepEqual(after.data.questions.map((q) => q.sort_order), [0, 1, 2]);
  assert.deepEqual(
    after.data.questions.map((q) => q.prompt),
    ['P0', 'P2', 'P4']
  );
  const max = await db.query<{ max: number }>(
    'SELECT max(sort_order)::int AS max FROM questions'
  );
  assert.equal(max.rows[0].max, 2);

  const missing = await deleteQuestions({ slug: 'deletes', sort_orders: [99] });
  assert.match(errText(missing), /No questions/);
  const still = await db.query<{ count: number }>('SELECT count(*)::int AS count FROM questions');
  assert.equal(still.rows[0].count, 3);
});
