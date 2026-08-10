/** Terminal-text helpers shared by the host and its test double. */

/**
 * Returns the last `count` lines of `text`, preserving a trailing newline.
 *
 * A trailing newline makes `split('\n')` yield a final empty element, so tailing
 * naively returns one fewer line than asked for.
 */
export function tailLines(text: string, count: number): string {
  if (count <= 0) {
    return '';
  }
  const endsWithNewline = text.endsWith('\n');
  const body = endsWithNewline ? text.slice(0, -1) : text;
  if (body.length === 0) {
    return text;
  }
  const lines = body.split('\n');
  if (lines.length <= count) {
    return text;
  }
  const tail = lines.slice(-count).join('\n');
  return endsWithNewline ? `${tail}\n` : tail;
}

/**
 * Strips the escape sequences shell-integration output carries, so
 * `cmux read-screen` prints readable text. `raw: true` keeps them.
 */
export function stripAnsi(text: string): string {
  return (
    text
      // CSI ... final byte, then OSC ... BEL/ST (shell integration markers).
      .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
      .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
      // Two-character escapes, then any remaining bare escape.
      .replace(/\x1b[@-Z\\-_]/g, '')
      .replace(/\x1b/g, '')
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
  );
}
