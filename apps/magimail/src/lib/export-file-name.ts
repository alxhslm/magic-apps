/**
 * A filesystem-safe name for an exported PDF, from the open thread's subject.
 *
 * Both the save dialog's default name (Export as PDF) and the shared file's
 * name (Share as PDF) come from Gmail's subject, which can carry any character
 * the compose field allows. macOS filenames forbid the replaced set, and a
 * hundred characters keeps a runaway subject from opening with a giant name.
 * Kept pure and in `lib/` because the two callers must agree on the same name
 * for the same thread, and neither has a view to read it from.
 */
export function exportPdfFileName(subject: string): string {
  return (
    subject
      .replace(/[/\\?%*:|"<>]/g, '-')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 100) || 'Email'
  );
}
