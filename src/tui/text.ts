// Text from hosts, agents and Git can hold escape codes that would act on the terminal, or
// characters that reorder a line. Everything shown goes through here first.
export function scrub<T>(value: T): T {
  if (typeof value === "string")
    return value
      .replace(/[\p{Cc}\u2028\u2029]+/gu, " ")
      .replace(/[\p{Cf}\p{Cs}]/gu, "") as T;
  if (Array.isArray(value)) return value.map(scrub) as T;
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [scrub(key), scrub(inner)]),
    ) as T;
  return value;
}

const codes = {
  bold: 1,
  dim: 2,
  reverse: 7,
  red: 31,
  green: 32,
  yellow: 33,
  blue: 34,
  magenta: 35,
  cyan: 36,
};
export type Style = keyof typeof codes;
const colors: Style[] = ["red", "green", "yellow", "blue", "magenta", "cyan"];
// Colour only repeats what a word or a shape says, so a terminal without it loses nothing.
export function painter(colored: boolean) {
  return (text: string, ...styles: Style[]): string => {
    const used = styles.filter((s) => colored || !colors.includes(s));
    return text && used.length ? `\x1b[${used.map((s) => codes[s]).join(";")}m${text}\x1b[0m` : text;
  };
}

export const width = (text: string) => Bun.stringWidth(text);
const segments = new Intl.Segmenter();
// Cuts or fills unstyled text to exactly this many columns.
export function fit(text: string, columns: number, end = " "): string {
  if (columns <= 0) return "";
  if (width(text) <= columns) return text + end.repeat(columns - width(text));
  let kept = "";
  let used = 0;
  for (const { segment } of segments.segment(text)) {
    const next = width(segment);
    if (used + next > columns - 1) break;
    kept += segment;
    used += next;
  }
  return `${kept}…${" ".repeat(columns - used - 1)}`;
}
// Fills a line that may hold styles.
export const pad = (line: string, columns: number) =>
  line + " ".repeat(Math.max(0, columns - width(line)));
// Breaks unstyled text at spaces, and inside a word only when the word alone is too long.
export function wrap(text: string, columns: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (let word of text.split(" ").filter(Boolean)) {
    if (line && width(line) + 1 + width(word) <= columns) {
      line += ` ${word}`;
      continue;
    }
    if (line) lines.push(line);
    while (width(word) > columns) {
      let head = "";
      for (const { segment } of segments.segment(word)) {
        if (head && width(head + segment) > columns) break;
        head += segment;
      }
      lines.push(head);
      word = word.slice(head.length);
    }
    line = word;
  }
  return line ? [...lines, line] : lines;
}

export function ago(at: string, now: number): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(at)) / 60_000));
  if (!Number.isFinite(minutes)) return "";
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / 1440)}d`;
}
const two = (n: number) => String(n).padStart(2, "0");
export function clock(at: string, now: number): string {
  const d = new Date(at);
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  return d.toDateString() === new Date(now).toDateString()
    ? time
    : `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${time}`;
}
export const lasted = (ms: number) =>
  ms < 1000 ? `${ms}ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 60_000)}m`;
