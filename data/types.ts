export interface Question {
  cat: string;
  question: string;
  answer: string;
  choices?: string[];
  /**
   * Select-multiple: the correct choices, each matching an entry in `choices`.
   * When present (with `choices`) the question is "select all that apply" and
   * is graded all-or-nothing. `answer` still has to be set; use the correct
   * choices joined with " | " so it reads sensibly anywhere it is displayed.
   */
  answers?: string[];
}

export interface QuizMeta {
  slug: string;
  title: string;
  icon: string;
  description: string;
  questions: Question[];
  section?: string;
  /** Upcoming test date (ISO, e.g. 2026-11-20). Card shows it in the
   *  Upcoming Tests section until the date passes. */
  testDate?: string;
}
