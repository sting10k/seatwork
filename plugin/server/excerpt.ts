/** Long texts cut to a length, the cut marked. */

/** The head of a text, `most` characters and an ellipsis when it is longer. */
export function clip(text: string, most: number): string {
  return text.length > most ? `${text.slice(0, most)}…` : text;
}
