import { progressOf, type Progress, type Stage } from "../core";
import {
  current,
  known,
  rows,
  type Data,
  type Model,
  type Row,
} from "./model";
import { ago, clock, fit, lasted, pad, painter, width, wrap, type Style } from "./text";

type Paint = ReturnType<typeof painter>;
export type Size = { columns: number; rows: number };
export const wide = (size: Size) => size.columns >= 100;

const labels: Record<Stage["name"], [string, Style]> = {
  held: ["Waiting for a person", "magenta"],
  broken: ["Needs a look", "red"],
  pending: ["Operation not finished", "yellow"],
  ready: ["Ready to merge", "green"],
  changes: ["Changes requested", "red"],
  failing: ["Checks failing", "red"],
  blocked: ["Blocked", "yellow"],
  review: ["In review", "blue"],
  checks: ["Waiting for checks", "blue"],
  working: ["In progress", "cyan"],
  merged: ["Merged, not cleaned up", "green"],
  retired: ["Retired, not cleaned up", "dim"],
  cleaned: ["Cleaned up", "dim"],
};
const marks: Record<Progress, [string, Style]> = {
  done: ["●", "green"],
  started: ["◐", "yellow"],
  failed: ["✕", "red"],
  open: ["○", "dim"],
};
const short = (sha: string | undefined) => sha?.slice(0, 10) ?? "";

function lastStep(data: Data, id: string) {
  return data.activity.steps.findLast((s) => s.id === id);
}

function list(model: Model, data: Data, found: Row[], columns: number, height: number, now: number, paint: Paint) {
  if (!found.length) {
    const hidden = data.tracks.filter((t) => t.phase === "cleaned").length;
    const text = model.filter
      ? `Nothing matches "${model.filter}".`
      : hidden && !model.cleaned
        ? `No open tracks. Press a to show ${hidden} cleaned up.`
        : "No tracks yet. Start one with tracks open ID.";
    return ["", ...wrap(text, columns - 2).map((l) => ` ${paint(l, "dim")}`)];
  }
  const chosen = current(model, found)!;
  const lines: string[] = [];
  let at = 0;
  let group: string | undefined;
  const pull = Math.max(0, ...found.map((r) => String(r.track.publication?.number ?? "").length));
  const owner = columns >= 64 ? 16 : 0;
  const name = columns - 2 - 10 - (pull ? pull + 2 : 0) - (owner ? owner + 1 : 0) - 6;
  for (const row of found) {
    const { track, stage } = row;
    if (stage.name !== group) {
      group = stage.name;
      const [label, style] = labels[stage.name];
      if (lines.length) lines.push("");
      const count = found.filter((r) => r.stage.name === group).length;
      lines.push(` ${paint(label, style, "bold")} ${paint(String(count), "dim")}`);
    }
    const on = row === chosen;
    if (on) at = lines.length;
    const progress = Object.values(progressOf(track, known(data, track.id)))
      .map((p) => paint(marks[p][0], marks[p][1]))
      .join(" ");
    const number = track.publication?.number;
    const last = lastStep(data, track.id);
    const title = fit(track.parent ? `${track.id} ↳ ${track.parent}` : track.id, name);
    lines.push(
      [
        on ? paint("▸ ", "bold") : "  ",
        on ? paint(title, model.focus === "list" ? "reverse" : "bold") : title,
        ` ${progress}`,
        pull ? ` ${paint(fit(number ? `#${number}` : "", pull + 1), "dim")}` : "",
        owner ? ` ${paint(fit(track.owner, owner), "dim")}` : "",
        paint(`${last ? ago(last.at, now) : ""}`.padStart(5), "dim"),
      ].join(""),
    );
  }
  // Keep the chosen row on screen with a little of what comes before and after it.
  const from = Math.max(0, Math.min(at - Math.floor(height / 2), lines.length - height));
  return lines.slice(from, from + height);
}

function details(data: Data, { track, stage }: Row, columns: number, now: number, paint: Paint) {
  const lines: string[] = [];
  const [label, style] = labels[stage.name];
  const r = known(data, track.id);
  const read = data.readiness.get(track.id);
  const text = (value: string, ...styles: Style[]) =>
    lines.push(...wrap(value, columns).map((l) => paint(l, ...styles)));
  const field = (name: string, value: string | undefined, ...styles: Style[]) => {
    if (!value) return;
    const parts = wrap(value, Math.max(8, columns - 11));
    parts.forEach((part, i) =>
      lines.push(`${paint(fit(i ? "" : name, 11), "dim")}${paint(part, ...styles)}`),
    );
  };
  const heading = (name: string) => lines.push("", paint(name, "bold"));
  text(track.id, "bold");
  text(label, style, "bold");
  if (stage.note) text(stage.note);
  if (stage.next) text(stage.next, "dim");
  lines.push("");
  const progress = Object.entries(progressOf(track, r));
  let line = "";
  for (const [name, state] of progress) {
    const cell = `${paint(marks[state][0], marks[state][1])} ${name}`;
    if (line && width(line) + 2 + width(cell) > columns) {
      lines.push(line);
      line = "";
    }
    line += (line ? "  " : "") + cell;
  }
  lines.push(line, "");
  field("Owner", track.owner);
  field("Model", track.model);
  field("Type", track.type);
  field("Issue", track.issue);
  field("PR", track.publication?.url ?? (track.publication?.number ? `#${track.publication.number}` : undefined));
  field("Branch", track.branch);
  field("Folder", track.phase === "cleaned" ? undefined : track.path);
  field(
    "Commit",
    track.head &&
      `${short(track.head)}${track.clean === false ? ", with uncommitted changes" : ""}${
        track.publication && track.publication.head !== track.head ? ", not published yet" : ""
      }`,
  );
  field(
    "Target",
    `${track.target.ref} ${short(track.target.sha)}${track.drift && track.phase === "active" ? ", which has moved" : ""}`,
  );
  field("Stacked on", track.parent);
  field("Under", track.activeDescendants.join(", "));
  field("Merged as", short(track.merged?.result));
  field("Replaced by", track.retired?.by ? `#${track.retired.by}` : undefined);
  if (track.hold) field("Held since", clock(track.hold.at, now));
  if (track.phase === "active") {
    heading("Blockers");
    if (!read) text("Reading…", "dim");
    else if ("failed" in read) text(read.failed, "red");
    else if (!read.blockers.length) text("None", "green");
    else
      for (const blocker of new Set(read.blockers))
        wrap(blocker, columns - 2).forEach((l, i) => lines.push(`${i ? "  " : "• "}${l}`));
  }
  if (r?.reviews && track.phase === "active") {
    heading("Review");
    text(`${r.reviews.approvals} of ${r.requiredApprovals} approvals`);
    if (r.reviews.blocked) text("Changes requested", "red");
    if (r.rounds?.changesRequested) text(`Changes were requested ${r.rounds.changesRequested} times`);
    if (r.unresolvedThreads) text(`${r.unresolvedThreads} open threads`, "yellow");
    if (r.sensitiveChanges) text(`Touches ${r.sensitiveChanges.join(", ")}`, "yellow");
  }
  const checks = [
    ...(r?.checks ?? []).map((c) => ({
      name: c.name,
      state: c.state,
      note: c.reason,
      required: r!.requiredChecks.includes(c.name),
    })),
    ...(r?.verified ?? []).map((c) => ({
      name: c.check,
      state: c.state,
      note: c.run && lasted(c.run.durationMs),
      required: c.required,
    })),
  ];
  if (checks.length && track.phase === "active") {
    heading("Checks");
    for (const c of checks) {
      const mark =
        marks[c.state === "pass" ? "done" : c.state === "pending" ? "started" : c.state === "missing" ? "open" : "failed"];
      const words = [c.state, c.note, c.required ? undefined : "not required"].filter(Boolean).join(", ");
      lines.push(`${paint(...mark)} ${fit(`${c.name}  ${words}`, columns - 2)}`);
    }
  }
  const steps = data.activity.steps.filter((s) => s.id === track.id);
  if (steps.length) {
    heading("Activity");
    lines.push(...steps.reverse().map((s) => step(s, columns, now, paint, false)));
  }
  return lines;
}

function step(s: Data["activity"]["steps"][number], columns: number, now: number, paint: Paint, named: boolean) {
  const outcome = s.code ? `refused: ${s.code}` : s.verdict === "request-changes" ? "changes requested" : s.verdict === "approve" ? "approved" : "";
  const narrow = columns < 56;
  const when = narrow ? 5 : 17;
  const id = named ? Math.max(10, Math.min(30, columns - when - 34)) : 0;
  const rest = columns - when - (id ? id + 1 : 0) - 10 - 7;
  return [
    paint(fit(narrow ? ago(s.at, now) : clock(s.at, now), when), "dim"),
    id ? `${fit(s.id, id)} ` : "",
    fit(s.step, 10),
    paint(fit(lasted(s.ms), 7), "dim"),
    paint(fit(outcome, rest), ...(s.code ? (["yellow"] as const) : s.verdict === "approve" ? (["green"] as const) : (["red"] as const))),
  ].join("");
}

function activity(model: Model, data: Data, columns: number, now: number, paint: Paint) {
  const wanted = model.filter.toLowerCase();
  const steps = data.activity.steps.filter((s) => s.id.toLowerCase().includes(wanted));
  if (!steps.length)
    return [
      "",
      ...wrap(
        wanted ? `Nothing matches "${model.filter}".` : "Nothing has been recorded on this machine yet.",
        columns - 2,
      ).map((l) => ` ${paint(l, "dim")}`),
    ];
  return steps.reverse().map((s) => ` ${step(s, columns - 2, now, paint, true)}`);
}

function numbers(model: Model, data: Data, columns: number, now: number, paint: Paint) {
  const { stats } = data.activity;
  const lines: string[] = [
    "",
    ` ${paint(model.days ? `Last ${model.days} days` : "All of it", "bold")}  ${paint("d changes the period", "dim")}`,
    ...wrap(
      stats.recordedSince
        ? `What ran on this machine since ${clock(stats.recordedSince, now)}`
        : "Nothing has been recorded on this machine yet.",
      columns - 2,
    ).map((l) => ` ${paint(l, "dim")}`),
    "",
  ];
  const row = (name: string, value: string) => lines.push(` ${fit(name, 34)}${fit(value, columns - 36)}`);
  row("Tracks worked on", String(stats.tracks.seen));
  row("Merged", String(stats.tracks.merged));
  row("Retired", String(stats.tracks.retired));
  row("Times changes were requested", String(stats.changesRequested.total));
  row("Pushes over running checks", String(stats.pushesOverRunningChecks));
  lines.push("", ` ${paint(fit("How long it takes", 34), "bold")}${paint(fit("half within   slowest", columns - 36), "dim")}`);
  const took = (hours: number) => (hours < 1 ? `${Math.round(hours * 60)} min` : `${hours.toFixed(1)} h`);
  for (const [name, spread] of [
    ["Open to publish", stats.hours.openToPublish],
    ["Publish to first verdict", stats.hours.publishToFirstVerdict],
    ["Approval to merge", stats.hours.approvalToMerge],
    ["Open to merge", stats.hours.openToMerge],
    ["Waiting for a person", stats.hours.onHold],
  ] as const)
    row(name, spread ? `${took(spread.median).padEnd(14)}${took(spread.slowest)}` : "-");
  const refusals = Object.entries(stats.refusals);
  if (refusals.length) {
    lines.push("", ` ${paint("Refused steps", "bold")}`);
    const most = Math.max(...refusals.map(([, n]) => n));
    const room = Math.max(1, Math.min(30, columns - 44));
    for (const [name, n] of refusals)
      lines.push(` ${fit(name, 34)}${paint("█".repeat(Math.max(1, Math.round((n / most) * room))), "yellow")} ${n}`);
  }
  return lines;
}

function help(columns: number, paint: Paint) {
  const lines = ["", ` ${paint("Keys", "bold")}`];
  for (const [key, text] of [
    ["↑ ↓  j k", "Move, or scroll the details"],
    ["Enter  Esc", "Go into a track's details and back"],
    ["PgUp PgDn g G", "Move by a page, to the top, to the end"],
    ["Tab  1 2 3", "Tracks, activity, numbers"],
    ["/", "Filter by ID, owner, branch, issue, model or PR number"],
    ["a", "Show or hide tracks that were cleaned up"],
    ["r", "Read everything again now"],
    ["q", "Quit"],
  ] as const)
    lines.push(` ${paint(fit(key, 16), "cyan")}${fit(text, columns - 18)}`);
  lines.push("", ` ${paint(fit("Marks: commit publish review checks merge", columns - 2), "bold")}`);
  for (const [state, word] of [["done", "done"], ["started", "under way"], ["failed", "failed or ended"], ["open", "not yet"]] as const)
    lines.push(` ${paint(...marks[state])} ${word}`);
  lines.push("", ...wrap("This screen only reads. To change a track, run the command it shows. What the host knows is read again every minute for the chosen track and every five minutes for the others.", columns - 2).map((l) => ` ${paint(l, "dim")}`));
  return lines;
}

// Draws exactly as many lines as the terminal has, each no wider than it.
export function render(model: Model, data: Data, size: Size, now: number, paint: Paint): string[] {
  const { columns } = size;
  if (columns < 40 || size.rows < 10)
    return [fit("Make this window larger", columns), ...Array(Math.max(0, size.rows - 1)).fill("")];
  const height = size.rows - 4;
  const found = rows(model, data);
  const chosen = current(model, found);

  const tabs = (["tracks", "activity", "stats"] as const)
    .map((v, i) => paint(` ${i + 1} ${{ tracks: "Tracks", activity: "Activity", stats: "Numbers" }[v]} `, ...(v === model.view ? (["reverse", "bold"] as const) : (["dim"] as const))))
    .join("");
  const room = columns - width(tabs) - 2;
  const active = data.tracks.filter((t) => t.phase === "active").length;
  const top = `${tabs}${paint(fit(`${data.activity.repository}, ${active} active`, Math.min(room, width(`${data.activity.repository}, ${active} active`))).padStart(room), "dim")}`;

  let body: string[];
  // Cuts to the window, and pulls the position back when the text has become shorter.
  const scrolled = (lines: string[]) => {
    model.scroll = Math.max(0, Math.min(model.scroll, lines.length - height));
    return lines.slice(model.scroll, model.scroll + height);
  };
  if (model.view === "help") body = scrolled(help(columns, paint));
  else if (model.view === "activity") body = scrolled(activity(model, data, columns, now, paint));
  else if (model.view === "stats") body = scrolled(numbers(model, data, columns, now, paint));
  else if (wide(size)) {
    const left = Math.floor(columns * 0.52);
    const listed = list(model, data, found, left, height, now, paint);
    const shown = chosen ? scrolled(details(data, chosen, columns - left - 4, now, paint)) : [];
    const rule = paint("│", ...(model.focus === "detail" ? [] : (["dim"] as const)));
    body = Array.from({ length: height }, (_, i) => `${pad(listed[i] ?? "", left)} ${rule} ${shown[i] ?? ""}`);
  } else if (model.focus === "detail" && chosen)
    body = scrolled(details(data, chosen, columns - 2, now, paint)).map((l) => ` ${l}`);
  else body = list(model, data, found, columns - 1, height, now, paint);

  const stale = now - data.at > 60_000;
  const bottom = data.failed
    ? paint(fit(` Showing ${clock(new Date(data.at).toISOString(), now)}. ${data.failed}`, columns), "red")
    : stale
      ? paint(fit(` Not updated since ${clock(new Date(data.at).toISOString(), now)}`, columns), "yellow")
      : model.typing
        ? fit(` / ${model.filter}▏ Enter keeps it, Esc clears it`, columns)
        : paint(
            fit(
              ` ${model.filter ? `/${model.filter}  Esc clears  ` : ""}↑↓ ${model.view === "tracks" && model.focus === "list" ? "move" : "scroll"}  ${
                model.view === "tracks" ? (model.focus === "detail" ? "Esc back  " : "Enter details  / filter  a cleaned up  ") : "Esc back  "
              }r refresh  ? help  q quit`,
              columns,
            ),
            "dim",
          );
  return [
    top,
    paint("─".repeat(columns), "dim"),
    ...Array.from({ length: height }, (_, i) => body[i] ?? ""),
    paint("─".repeat(columns), "dim"),
    bottom,
  ];
}
