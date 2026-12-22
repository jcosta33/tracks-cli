import { stageOf, stages, type RunResults, type Stage, type watch } from "../core";

export type Track = RunResults["status"]["lanes"][number];
export type Readiness = RunResults["readiness"];
export type Activity = Awaited<ReturnType<ReturnType<typeof watch>["activity"]>>;
// Everything here has been scrubbed.
export type Data = {
  tracks: Track[];
  readiness: Map<string, Readiness | { failed: string }>;
  activity: Activity;
  // When the tracks were last read, and why the latest attempt failed.
  at: number;
  failed?: string;
};
export type View = "tracks" | "activity" | "stats" | "help";
export type Model = {
  view: View;
  // With the details in focus, the arrow keys scroll them.
  focus: "list" | "detail";
  selected?: string;
  // The first line shown of the details, the activity and so on.
  scroll: number;
  filter: string;
  typing: boolean;
  cleaned: boolean;
  days?: number;
};
export const start = (): Model => ({
  view: "tracks",
  focus: "list",
  scroll: 0,
  filter: "",
  typing: false,
  cleaned: false,
});

export const known = (data: Data, id: string): Readiness | undefined => {
  const found = data.readiness.get(id);
  return found && !("failed" in found) ? found : undefined;
};
export type Row = { track: Track; stage: Stage };
// The tracks on the list, grouped by stage.
export function rows(model: Model, data: Data): Row[] {
  const wanted = model.filter.toLowerCase();
  return data.tracks
    .filter((t) => model.cleaned || t.phase !== "cleaned")
    .filter((t) =>
      [t.id, t.owner, t.branch, t.type, t.issue, t.model, t.publication?.number]
        .some((v) => v !== undefined && String(v).toLowerCase().includes(wanted)),
    )
    .map((track) => ({ track, stage: stageOf(track, known(data, track.id)) }))
    .sort(
      (a, b) =>
        stages.indexOf(a.stage.name) - stages.indexOf(b.stage.name) ||
        a.track.id.localeCompare(b.track.id),
    );
}
// The chosen track, or the first one when it is gone from the list.
export const current = (model: Model, list: Row[]): Row | undefined =>
  list.find((r) => r.track.id === model.selected) ?? list[0];

export type Action = "quit" | "refresh" | undefined;
const tabs: View[] = ["tracks", "activity", "stats"];
const periods = [undefined, 7, 30];

// Splits what the terminal sent into keys. A fast typist or a paste sends several at once.
export const keys = (input: string): string[] =>
  input.match(/\x1b(?:\[[0-9;?]*[ -/]*[@-~]|O[A-Za-z])|[\s\S]/gu) ?? [];

const names: Record<string, string> = {
  "\x1b[A": "up",
  "\x1bOA": "up",
  k: "up",
  "\x1b[B": "down",
  "\x1bOB": "down",
  j: "down",
  "\x1b[5~": "pageup",
  "\x1b[6~": "pagedown",
  " ": "pagedown",
  "\x1b[H": "home",
  "\x1bOH": "home",
  "\x1b[1~": "home",
  g: "home",
  "\x1b[F": "end",
  "\x1bOF": "end",
  "\x1b[4~": "end",
  G: "end",
  "\r": "open",
  "\n": "open",
  "\x1b[C": "open",
  "\x1bOC": "open",
  l: "open",
  "\x1b": "back",
  "\x1b[D": "back",
  "\x1bOD": "back",
  h: "back",
  "\t": "next",
  "\x1b[Z": "previous",
};

// Applies one key. Drawing keeps the scroll position inside its text.
export function press(model: Model, key: string, data: Data, page: number): Action {
  if (key === "\x03") return "quit";
  if (model.typing) {
    if (key === "\r" || key === "\n") model.typing = false;
    else if (key === "\x1b") Object.assign(model, { typing: false, filter: "" });
    else if (key === "\x7f" || key === "\b") model.filter = [...model.filter].slice(0, -1).join("");
    else if (!/^[\p{C}]/u.test(key)) model.filter += key;
    return undefined;
  }
  const go = (view: View) => Object.assign(model, { view, focus: "list", scroll: 0 });
  const name = Object.hasOwn(names, key) ? names[key]! : key;
  switch (name) {
    case "q":
      return "quit";
    case "r":
      return "refresh";
    case "?":
      go(model.view === "help" ? "tracks" : "help");
      return undefined;
    case "/":
      if (model.view === "tracks" || model.view === "activity")
        Object.assign(model, { typing: true, focus: "list", scroll: 0 });
      return undefined;
    case "a":
      model.cleaned = !model.cleaned;
      return undefined;
    case "d":
      if (model.view !== "stats") return undefined;
      model.days = periods[(periods.indexOf(model.days) + 1) % periods.length];
      return "refresh";
    case "1":
    case "2":
    case "3":
      go(tabs[Number(name) - 1]!);
      return undefined;
    case "next":
    case "previous":
      go(tabs[(Math.max(0, tabs.indexOf(model.view)) + (name === "next" ? 1 : 2)) % 3]!);
      return undefined;
    case "back":
      if (model.view !== "tracks") go("tracks");
      else if (model.focus === "detail") Object.assign(model, { focus: "list", scroll: 0 });
      else model.filter = "";
      return undefined;
  }
  const step = {
    up: -1,
    down: 1,
    pageup: -page,
    pagedown: page,
    home: -Infinity,
    end: Infinity,
  }[name];
  if (model.view === "tracks" && model.focus === "list") {
    const list = rows(model, data);
    const at = current(model, list);
    if (!at) return undefined;
    if (name === "open") Object.assign(model, { focus: "detail", selected: at.track.id, scroll: 0 });
    if (step === undefined) return undefined;
    const to = Math.min(list.length - 1, Math.max(0, list.indexOf(at) + step));
    Object.assign(model, { selected: list[to]!.track.id, scroll: 0 });
  } else if (step !== undefined)
    model.scroll = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, model.scroll + step));
  return undefined;
}
