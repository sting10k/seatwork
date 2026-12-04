import { MORE_LINES, numbering, type Episode, type Item } from "./episodes";

/** The narrator's answer as its tool takes it: held to what its prompt showed, each way it falls short said back to the narrator, so it fixes its call in the same turn. */

/** A line that holds: its episode, the items it rests on, and the addresses of those that open what they name; `truncated` where one of those was cut. */
export interface CheckedLine {
  episode: number;
  text: string;
  sources: string[];
  items: Item[];
  truncated: boolean;
}

/** An answer that holds. */
export interface Checked {
  lines: CheckedLine[];
}

/** The limits an answer is held to. */
export interface AnswerLimits {
  linesMost: number;
  lineChars: number;
}

const PROBLEMS_MOST = 20;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const whole = (value: unknown): value is number => Number.isInteger(value);
const said = (value: unknown): string => (typeof value === "string" ? value.normalize("NFC").trim() : "");

/** Holds a call of the narrator's tool to what its prompt showed, and takes it whole or not at all: a line needs items of one episode it was shown and stays within its bounds; any other key is not read. Returns what to fix when anything falls short, the first PROBLEMS_MOST of it. */
export function checkAnswer(
  answer: Record<string, unknown>,
  episodes: readonly Episode[],
  context: { limits: AnswerLimits },
): { checked: Checked } | { problems: string[] } {
  const { limits } = context;
  const problems: string[] = [];
  const numbered = numbering(episodes);
  const at = (n: number) => numbered[n - 1];
  /** The entries of the list the answer gives under `key`. */
  const listOf = (key: string): unknown[] => {
    const value = answer[key];
    if (Array.isArray(value)) return value;
    problems.push(`\`${key}\` is an array`);
    return [];
  };

  const lines: CheckedLine[] = [];
  const perEpisode = new Map<number, number>();
  listOf("lines").forEach((raw, index) => {
    const label = `lines[${index}]`;
    if (!isObject(raw)) return problems.push(`${label} is an object with \`text\` and \`sources\``);
    const text = said(raw.text);
    if (!text) return problems.push(`${label}: \`text\` is empty`);
    if (text.length > limits.lineChars)
      problems.push(`${label} is ${text.length} characters; at most ${limits.lineChars}: ${MORE_LINES}`);
    if (!Array.isArray(raw.sources) || raw.sources.length === 0 || !raw.sources.every(whole))
      return problems.push(`${label}: \`sources\` lists the numbers of the items it rests on, as [3, 4]`);
    const numbers = [...new Set(raw.sources as number[])];
    const unshown = numbers.filter((n) => !at(n));
    if (unshown.length)
      return problems.push(
        `${label} cites ${unshown.map((n) => `[${n}]`).join(", ")}, which this prompt does not show; its items are [1] to [${numbered.length}]`,
      );
    const episode = at(numbers[0]).episode;
    if (numbers.some((n) => at(n).episode !== episode))
      return problems.push(`${label} cites items of more than one episode; a line rests on the items of one`);
    const items = numbers.map((n) => at(n).item);
    const count = (perEpisode.get(episode) ?? 0) + 1;
    perEpisode.set(episode, count);
    if (count === limits.linesMost + 1)
      problems.push(`episode ${episode + 1} has more than ${limits.linesMost} lines: keep the ones that matter most`);
    lines.push({
      episode,
      text,
      sources: items.filter((item) => !item.unkept).map((item) => item.address),
      items,
      truncated: items.some((item) => item.truncated && !item.unkept),
    });
  });

  if (problems.length > PROBLEMS_MOST)
    return { problems: [...problems.slice(0, PROBLEMS_MOST), `${problems.length - PROBLEMS_MOST} more like these`] };
  if (problems.length) return { problems };
  return { checked: { lines } };
}
