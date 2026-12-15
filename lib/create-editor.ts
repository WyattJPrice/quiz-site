export type EditorQuestionType = 'fill_blank' | 'multiple_choice';

export interface EditorQuestion {
  uid: string;
  type: EditorQuestionType;
  category: string;
  prompt: string;
  answer: string;
  choices: string[];
  answerIdx: number;
  /** Multiple choice only: "select all that apply", with several correct choices. */
  selectMultiple: boolean;
  /** Indexes into `choices` of every correct choice when `selectMultiple` is on. */
  answerIdxs: number[];
  expanded: boolean;
}

/** The correct choices of a select-multiple question, trimmed and in choice order. */
export function selectedAnswers(q: EditorQuestion): string[] {
  return [...new Set(q.answerIdxs)]
    .sort((a, b) => a - b)
    .map((i) => q.choices[i]?.trim() ?? '')
    .filter(Boolean);
}

/** True when the question has a usable correct answer marked. */
export function hasCorrectAnswer(q: EditorQuestion): boolean {
  if (q.type !== 'multiple_choice') return q.answer.trim().length > 0;
  if (q.selectMultiple) return selectedAnswers(q).length > 0;
  return (q.choices[q.answerIdx] ?? '').trim().length > 0;
}

export function countBlanks(prompt: string): number {
  return (prompt.match(/_{5,}/g) ?? []).length;
}

let uidCounter = 0;

export function nextUid(): string {
  uidCounter += 1;
  return `q-${uidCounter}`;
}

export function makeEditorQuestion(
  partial: Partial<EditorQuestion> & { type: EditorQuestionType }
): EditorQuestion {
  return {
    uid: nextUid(),
    category: partial.category ?? '',
    prompt: partial.prompt ?? '',
    answer: partial.answer ?? '',
    choices: partial.choices ?? [],
    answerIdx: partial.answerIdx ?? 0,
    selectMultiple: partial.selectMultiple ?? false,
    answerIdxs: partial.answerIdxs ?? [],
    expanded: partial.expanded ?? false,
    type: partial.type,
  };
}
