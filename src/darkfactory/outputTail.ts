const CUT_MARKER = '[earlier text cut]\n';

/** The end of `text` in at most `max` characters, marker included. A surrogate pair is never split.
 *  NUL is dropped: SQLite cuts a text there and Postgres refuses the save. */
export function keepTail(text: string, max: number): string {
  text = text.replaceAll('\0', '');
  if (text.length <= max) return text;
  let start = text.length - (max - CUT_MARKER.length);
  const first = text.charCodeAt(start);
  if (first >= 0xdc00 && first <= 0xdfff) start++;
  return CUT_MARKER + text.slice(start);
}

/** The start of `text` in at most `max` characters. A surrogate pair is never split. */
export function keepStart(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '')}…`;
}
