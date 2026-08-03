/**
 * Levenshtein distance, for `aiGenerations.editDistance`.
 *
 * `PLAN.md` §6: "Track whether the operator edited the output and by how much —
 * edit distance over time is the signal for whether the prompt needs a new
 * version." A prompt whose drafts get sent untouched is working; one whose
 * drafts get rewritten every time is not, and the number is how that shows up
 * before the operator consciously notices it.
 *
 * Two rows rather than the full matrix: the emails are short, but the review
 * queue computes this for every draft the operator opens, and there is no
 * reason to allocate an n×m grid to answer a question that only ever needs the
 * previous row.
 */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  let current = new Array<number>(b.length + 1);

  for (let i = 1; i <= a.length; i += 1) {
    current[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const substitution = (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1);
      const insertion = (current[j - 1] ?? 0) + 1;
      const deletion = (previous[j] ?? 0) + 1;
      current[j] = Math.min(substitution, insertion, deletion);
    }
    [previous, current] = [current, previous];
  }

  return previous[b.length] ?? 0;
}

/**
 * Edit distance as a share of the original, so drafts of different lengths are
 * comparable.
 *
 * A 40-character change to a 60-word email and the same change to a 200-word
 * one are not the same event, and a dashboard that plots raw distance would
 * show the prompt getting worse when the emails merely got longer.
 */
export function editRatio(original: string, edited: string): number {
  if (original.length === 0) return edited.length === 0 ? 0 : 1;
  return editDistance(original, edited) / original.length;
}
