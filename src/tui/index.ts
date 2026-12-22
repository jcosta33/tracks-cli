import { watch } from "../core";
import { LanesError, type Options } from "../runtime";
import { current, keys, press, rows, start, type Data, type Track } from "./model";
import { render } from "./screen";
import { painter, scrub } from "./text";

const localMs = 3000;
const chosenMs = 60_000;
const othersMs = 300_000;

// The host is asked again at once when any of this changed.
const fingerprint = (t: Track) =>
  JSON.stringify([
    t.head, t.clean, t.target, t.currentTarget, t.publication, t.reviews, t.hold, t.pending,
    t.verified, t.error,
  ]);

// Keeps a screen up to date until the person leaves it.
export async function show(options: Options): Promise<void> {
  const { stdin, stdout } = process;
  if (!stdin.isTTY || !stdout.isTTY)
    throw new LanesError("NO_TERMINAL", "tui needs a terminal; use status --json elsewhere");
  const quit = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, quit.signal]) : quit.signal;
  const source = watch({ ...options, signal });
  const model = start();
  const paint = painter(!process.env.NO_COLOR);

  // The first read happens in plain view, so a repository without Tracks gets an ordinary error.
  let raw = (await source.status()).lanes;
  const data: Data = {
    tracks: scrub(raw),
    readiness: new Map(),
    activity: scrub(await source.activity()),
    at: Date.now(),
  };
  const asked = new Map<string, { at: number; fingerprint: string }>();

  const size = () => ({ columns: stdout.columns || 80, rows: stdout.rows || 24 });
  let shown = "";
  const draw = () => {
    if (signal.aborted) return;
    const lines = render(model, data, size(), Date.now(), paint);
    const frame = lines.map((line, i) => `\x1b[${i + 1};1H${line}\x1b[K`).join("");
    if (frame === shown) return;
    shown = frame;
    // Terminals that know the outer codes show the whole frame at once.
    stdout.write(`\x1b[?2026h${frame}\x1b[?2026l`);
  };
  // Each waiting loop can be woken early.
  const waiting = new Set<() => void>();
  const pause = (ms: number) =>
    new Promise<void>((done) => {
      const end = () => {
        clearTimeout(timer);
        waiting.delete(end);
        done();
      };
      const timer = setTimeout(end, ms);
      waiting.add(end);
      if (signal.aborted) end();
    });
  const wake = () => [...waiting].forEach((end) => end());

  const local = async () => {
    while (!signal.aborted) {
      const began = Date.now();
      try {
        const [status, activity] = [await source.status(), await source.activity(model.days)];
        raw = status.lanes;
        Object.assign(data, {
          tracks: scrub(raw),
          activity: scrub(activity),
          at: Date.now(),
          failed: undefined,
        });
      } catch (error) {
        data.failed = scrub(error instanceof Error ? error.message : String(error));
      }
      draw();
      // Reading many tracks takes longer, so it also happens less often.
      await pause(Math.max(localMs, 5 * (Date.now() - began)));
    }
  };
  const due = (): Track | undefined => {
    const chosen = current(model, rows(model, data))?.track.id;
    const active = raw.filter((t) => t.phase === "active");
    for (const id of asked.keys()) if (!active.some((t) => t.id === id)) asked.delete(id);
    active.sort(
      (a, b) =>
        Number(b.id === chosen) - Number(a.id === chosen) ||
        (asked.get(a.id)?.at ?? 0) - (asked.get(b.id)?.at ?? 0),
    );
    return active.find((t) => {
      const last = asked.get(t.id);
      return (
        !last ||
        last.fingerprint !== fingerprint(t) ||
        Date.now() - last.at >= (t.id === chosen ? chosenMs : othersMs)
      );
    });
  };
  const hosted = async () => {
    while (!signal.aborted) {
      const track = due();
      if (!track) {
        await pause(1000);
        continue;
      }
      asked.set(track.id, { at: Date.now(), fingerprint: fingerprint(track) });
      try {
        data.readiness.set(track.id, scrub(await source.readiness(track.id, track.owner)));
      } catch (error) {
        data.readiness.set(track.id, {
          failed: scrub(error instanceof Error ? error.message : String(error)),
        });
      }
      draw();
    }
  };

  const typed = (input: string) => {
    for (const key of keys(input)) {
      const action = press(model, key, data, Math.max(1, size().rows - 6));
      if (action === "quit") return quit.abort();
      if (action === "refresh") {
        const chosen = current(model, rows(model, data))?.track.id;
        if (chosen) asked.delete(chosen);
        wake();
      }
    }
    draw();
  };
  const resized = () => {
    shown = "";
    draw();
  };
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    stdout.write("\x1b[0m\x1b[?7h\x1b[?25h\x1b[?1049l");
    if (stdin.isTTY) stdin.setRawMode(false);
  };
  // The other screen, without a cursor and without wrapping.
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  stdin.on("data", typed);
  stdin.resume();
  stdout.on("resize", resized);
  process.once("exit", restore);
  stdout.write("\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[2J");
  signal.addEventListener("abort", () => {
    restore();
    wake();
  });
  // Ages and the notice about old data move on without news.
  const tick = setInterval(draw, 1000);
  try {
    draw();
    await Promise.all([local(), hosted()]);
  } finally {
    clearInterval(tick);
    restore();
    stdin.off("data", typed);
    stdin.pause();
    stdout.off("resize", resized);
    process.off("exit", restore);
  }
}
