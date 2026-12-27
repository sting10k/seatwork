import { plainText } from "../persisted";

/** The YAML front matter a Markdown file opens with, as Open Skills writes it: its `name`, its `description`, and the text after it. */

const HEAD = /^---[ \t]*\n(?:([\s\S]*?)\n)?---[ \t]*(?:\n|$)/;
const KEY = /^[A-Za-z][\w-]*:/m;
const NAME_MOST = 100;
const ABOUT_MOST = 1024;

/** What a Markdown file's front matter gives, `name` and `description` empty where it gives none, and `body`, the trimmed text after it, or the whole text where the file opens with none. */
export interface FrontMatter {
  name: string;
  description: string;
  body: string;
}

/** Text of `most` characters at most, cut with an ellipsis. */
const cut = (text: string, most: number): string => (text.length > most ? `${text.slice(0, most - 3)}...` : text);

/** A top-level key's text: a plain, quoted, folded or literal value, its lines joined by spaces; empty where the lines give none. */
function scalar(lines: readonly string[], key: string): string {
  const at = lines.findIndex((line) => line.startsWith(`${key}:`));
  if (at < 0) return "";
  const first = lines[at].slice(key.length + 1).trim();
  const more: string[] = [];
  for (const line of lines.slice(at + 1)) {
    if (line.trim() && !/^\s/.test(line)) break;
    more.push(line.trim());
  }
  let text = [...(/^[>|][+-]?\d*$/.test(first) ? [] : [first]), ...more].filter(Boolean).join(" ");
  if (first.startsWith('"')) text = text.slice(1, text.endsWith('"') ? -1 : undefined).replace(/\\(.)/g, "$1");
  else if (first.startsWith("'")) text = text.slice(1, text.endsWith("'") ? -1 : undefined).replaceAll("''", "'");
  return text.replace(/\s+/g, " ").trim();
}

/** Reads a Markdown file's text: a block between two rules that names no key is text, not front matter. */
export function frontMatter(raw: string): FrontMatter {
  const text = plainText(raw);
  const [whole, head = ""] = HEAD.exec(text) ?? [""];
  if (whole && head && !KEY.test(head)) return { name: "", description: "", body: text.trim() };
  const lines = head.split("\n");
  return {
    name: cut(scalar(lines, "name"), NAME_MOST),
    description: cut(scalar(lines, "description"), ABOUT_MOST),
    body: text.slice(whole.length).trim(),
  };
}
