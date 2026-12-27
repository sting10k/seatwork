/** A local date and time as a file's name holds it: what the room sets aside is named by one, and GC reads it back for its age. */

const STAMP = /^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)$/;

/** A local date and time for a file name: 20261012-145625. */
export function stamp(now = new Date()): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
}

/** The time a stamp names, in ms; null for a text that is none. */
export function stampedAt(text: string): number | null {
  const at = STAMP.exec(text);
  return at && new Date(+at[1], +at[2] - 1, +at[3], +at[4], +at[5], +at[6]).getTime();
}
