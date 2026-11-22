import config from "../../shared/mail.json";

/** A mail's header values as a header writes them, and the room's note on a mail as the store keeps it. */

const CUT_MARK = " [the rest of the room's note was cut]";

/** What would end a header written as entities. */
const escaped = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** A header value as one line, with what would end the header written as entities. */
export const attribute = (value: string) => escaped(value.replace(/\s+/g, " ").trim());

/** The room's note as the store keeps it: as it is while its header writes it within `roomNoteChars`, else cut where the mark that says so still fits. */
export function keptNote(why: string): string {
  if (attribute(why).length <= config.roomNoteChars) return why;
  let room = config.roomNoteChars - CUT_MARK.length;
  let kept = "";
  for (const char of why.replace(/\s+/g, " ").trim()) {
    room -= escaped(char).length;
    if (room < 0) break;
    kept += char;
  }
  return `${kept.trimEnd()}${CUT_MARK}`;
}
