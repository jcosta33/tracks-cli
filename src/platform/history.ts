import { appendFileSync, existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { LanesError } from "../runtime";

// One finished step on a track. It holds no texts, because people write those freely.
export type Step = {
  at: string;
  id: string;
  step: string;
  ms: number;
  // The error code of a step that was refused or failed.
  code?: string;
  verdict?: "approve" | "request-changes";
  // The push came while checks of the previous commit were still running.
  replaced?: true;
};
const fileOf = (commonDir: string) => join(commonDir, "lanes", "history.jsonl");
const link = (file: string) => existsSync(file) && lstatSync(file).isSymbolicLink();

// Appends one line, which the system writes at once. History is there to learn from, so a line
// that cannot be written is dropped instead of failing the step it describes.
export function remember(commonDir: string, step: Step): void {
  try {
    const file = fileOf(commonDir);
    if (!existsSync(join(commonDir, "lanes")) || link(file)) return;
    appendFileSync(file, `${JSON.stringify(step)}\n`, { mode: 0o600 });
  } catch {}
}
function step(line: string): Step | undefined {
  try {
    const s = JSON.parse(line);
    return s &&
      [s.at, s.id, s.step].every((v) => typeof v === "string") &&
      typeof s.ms === "number" &&
      Number.isFinite(Date.parse(s.at))
      ? s
      : undefined;
  } catch {
    return undefined;
  }
}
export function history(commonDir: string): { steps: Step[]; unreadable: number } {
  const file = fileOf(commonDir);
  if (!existsSync(file)) return { steps: [], unreadable: 0 };
  if (link(file)) throw new LanesError("UNSAFE_PATH", "Symlink in state storage");
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  const steps = lines.flatMap((line) => step(line) ?? []);
  return { steps, unreadable: lines.length - steps.length };
}
