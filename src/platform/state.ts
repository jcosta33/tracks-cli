import { Database } from "bun:sqlite";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { checkCancelled, LanesError } from "../runtime";
export type Target = { ref: string; sha: string };
export type Publication = {
  head: string;
  base: string;
  number?: number;
  url?: string;
};
export type Evidence = {
  head: string;
  base: string;
  mergeBase: string;
  patchDigest: string;
  signature: string;
};
export type ReviewSummary = {
  scope: string;
  checks: string;
  limitations?: string;
};
export function validSummary(v: unknown): v is ReviewSummary {
  return (
    object(v) &&
    "scope" in v &&
    "checks" in v &&
    Object.entries(v).every(
      ([key, value]) =>
        ["scope", "checks", "limitations"].includes(key) &&
        typeof value === "string" &&
        value.trim().length > 0 &&
        value.length <= 2000,
    )
  );
}
export type Receipt = {
  summary?: ReviewSummary;
  reviewer: string;
  verdict: "approve" | "request-changes";
  signature: string;
};
// One run of a check that Tracks made itself.
export type Verification = {
  check: string;
  // Digest of what the policy asked to run.
  definition: string;
  head: string;
  code: number | null;
  timedOut: boolean;
  durationMs: number;
  outputDigest: string;
  at: string;
};
function verification(v: unknown): v is Verification {
  return (
    object(v) &&
    ["check", "definition", "head", "outputDigest", "at"].every(
      (key) => typeof v[key] === "string",
    ) &&
    (v.code === null || Number.isSafeInteger(v.code)) &&
    typeof v.timedOut === "boolean" &&
    typeof v.durationMs === "number"
  );
}
// What a track is for. Commands record these once and use the recorded values from then on.
export type TrackDetails = { type?: string; issue?: string; model?: string };
export type Lane = TrackDetails & {
  id: string;
  branch: string;
  path: string;
  owner: string;
  parent?: string;
  target: Target;
  phase: "active" | "merged" | "retired" | "cleaned";
  publication?: Publication;
  // onto is the base commit the result landed on. Tracks merged by older versions lack it.
  merged?: { head: string; result: string; onto?: string };
  // Why a track ended without a merge, and the pull request that replaced it.
  retired?: Retired;
  reviews: Receipt[];
  // How often a local reviewer asked for changes. A host keeps its own history.
  rounds?: number;
  // Set while the track waits for a person.
  hold?: { reason: string; at: string };
  // The latest run of each check.
  verified?: Verification[];
  // The unfinished operation on this track, written before its first outside effect.
  pending?: Pending;
};
export type Retired = { head: string; reason: string; by?: number };
export type Pending = {
  kind:
    | "open"
    | "sync"
    | "publish"
    | "ready"
    | "review"
    | "merge"
    | "retire"
    | "cleanup";
  laneId: string;
  before?: string;
  target?: Target;
  publication?: Publication;
  receipt?: Receipt;
  operationId?: string;
  scopeDigest?: string;
  pushDigest?: string;
  priorTip?: string | null;
  retired?: Retired;
  rejectionStatus?: 401 | 403 | 404 | 422;
  mergeStrategy?: "merge" | "squash" | "rebase";
};
export type State = {
  version: 2;
  lanes: Record<string, Lane>;
};
function safe(path: string): void {
  if (existsSync(path) && lstatSync(path).isSymbolicLink())
    throw new LanesError("UNSAFE_PATH", "Symlink in state storage");
}
const empty = (): State => ({
  version: 2,
  lanes: Object.create(null) as Record<string, Lane>,
});
function object(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
function publication(v: unknown): boolean {
  return (
    object(v) &&
    typeof v.head === "string" &&
    typeof v.base === "string" &&
    (v.number === undefined ||
      (Number.isSafeInteger(v.number) && Number(v.number) > 0)) &&
    (v.url === undefined || typeof v.url === "string")
  );
}
function receipt(v: unknown): boolean {
  return (
    object(v) &&
    (v.summary === undefined || validSummary(v.summary)) &&
    typeof v.reviewer === "string" &&
    (v.verdict === "approve" || v.verdict === "request-changes") &&
    typeof v.signature === "string"
  );
}
function retired(v: unknown): boolean {
  return (
    object(v) &&
    typeof v.head === "string" &&
    typeof v.reason === "string" &&
    (v.by === undefined || Number.isSafeInteger(v.by))
  );
}
function pendingOperation(v: unknown): v is Pending {
  if (!object(v) || typeof v.laneId !== "string") return false;
  if (
    !["open", "sync", "publish", "ready", "review", "merge", "retire", "cleanup"].includes(
      String(v.kind),
    )
  )
    return false;
  if (v.before !== undefined && typeof v.before !== "string") return false;
  for (const digest of [v.scopeDigest, v.pushDigest])
    if (
      digest !== undefined &&
      (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest))
    )
      return false;
  return (
    (v.priorTip === undefined ||
      v.priorTip === null ||
      (typeof v.priorTip === "string" &&
        /^[a-f0-9]{40}([a-f0-9]{24})?$/.test(v.priorTip))) &&
    (v.rejectionStatus === undefined ||
      (typeof v.rejectionStatus === "number" &&
        [401, 403, 404, 422].includes(v.rejectionStatus))) &&
    (v.mergeStrategy === undefined ||
      ["merge", "squash", "rebase"].includes(String(v.mergeStrategy))) &&
    (v.operationId === undefined || typeof v.operationId === "string") &&
    (v.publication === undefined || publication(v.publication)) &&
    (v.receipt === undefined || receipt(v.receipt)) &&
    (v.retired === undefined || retired(v.retired)) &&
    (v.target === undefined ||
      (object(v.target) &&
        typeof v.target.ref === "string" &&
        typeof v.target.sha === "string"))
  );
}
function decode(raw: string): State {
  try {
    const x: unknown = JSON.parse(raw);
    if (!x || typeof x !== "object" || Array.isArray(x)) throw 0;
    const s = x as Record<string, unknown>;
    if (
      (s.version !== 1 && s.version !== 2) ||
      !s.lanes ||
      typeof s.lanes !== "object" ||
      Array.isArray(s.lanes)
    )
      throw 0;
    const lanes = Object.create(null) as Record<string, Lane>;
    for (const [id, value] of Object.entries(s.lanes)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) throw 0;
      const l = value as Record<string, unknown>;
      if (
        l.id !== id ||
        typeof l.branch !== "string" ||
        typeof l.path !== "string" ||
        typeof l.owner !== "string" ||
        !["active", "merged", "retired", "cleaned"].includes(String(l.phase)) ||
        !l.target ||
        typeof l.target !== "object" ||
        typeof (l.target as Record<string, unknown>).ref !== "string" ||
        typeof (l.target as Record<string, unknown>).sha !== "string" ||
        !Array.isArray(l.reviews)
      )
        throw 0;
      for (const key of ["parent", "type", "issue", "model"])
        if (l[key] !== undefined && typeof l[key] !== "string") throw 0;
      if (l.publication !== undefined && !publication(l.publication)) throw 0;
      if (
        l.merged !== undefined &&
        (!object(l.merged) ||
          typeof l.merged.head !== "string" ||
          typeof l.merged.result !== "string" ||
          (l.merged.onto !== undefined && typeof l.merged.onto !== "string"))
      )
        throw 0;
      if (l.retired !== undefined && !retired(l.retired)) throw 0;
      if (!l.reviews.every(receipt)) throw 0;
      if (
        (l.rounds !== undefined && !Number.isSafeInteger(l.rounds)) ||
        (l.hold !== undefined &&
          (!object(l.hold) ||
            typeof l.hold.reason !== "string" ||
            typeof l.hold.at !== "string"))
      )
        throw 0;
      if (
        l.verified !== undefined &&
        (!Array.isArray(l.verified) || !l.verified.every(verification))
      )
        throw 0;
      if (
        l.pending !== undefined &&
        (!pendingOperation(l.pending) || l.pending.laneId !== id)
      )
        throw 0;
      lanes[id] = value as Lane;
    }
    // Version 1 kept one journal for the whole repository. It moves to the track it names.
    if (s.pending !== undefined) {
      if (s.version !== 1 || !pendingOperation(s.pending)) throw 0;
      const lane = lanes[s.pending.laneId];
      if (!lane || lane.pending) throw 0;
      lane.pending = s.pending;
    }
    return { version: 2, lanes };
  } catch {
    throw new LanesError(
      "INVALID_STATE",
      "State is corrupt or has an unsupported version",
    );
  }
}
export class Store {
  private readonly dir: string;
  private readonly file: string;
  private readonly lock: string;
  constructor(
    commonDir: string,
    private readonly signal?: AbortSignal,
  ) {
    this.dir = join(commonDir, "lanes");
    this.file = join(this.dir, "state.sqlite");
    this.lock = join(this.dir, "mutex.sqlite");
  }
  read(): State {
    checkCancelled(this.signal);
    safe(this.dir);
    safe(this.file);
    if (!existsSync(this.file)) return empty();
    let db: Database | undefined;
    try {
      db = new Database(this.file, { readonly: true });
      db.exec("PRAGMA busy_timeout=10000");
      const table = db
        .query(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='state'",
        )
        .get();
      if (!table) return empty();
      const row = db.query("SELECT value FROM state WHERE id=1").get() as {
        value: string;
      } | null;
      return row ? decode(row.value) : empty();
    } catch (e) {
      if (e instanceof LanesError) throw e;
      throw new LanesError("INVALID_STATE", "Cannot read state");
    } finally {
      db?.close();
    }
  }
  // Holds one lock per name for a whole operation. Names are taken in order, so two commands
  // that need the same pair cannot wait for each other.
  async holding<T>(
    names: string[],
    fn: () => Promise<T>,
    waitMs = 10000,
  ): Promise<T> {
    checkCancelled(this.signal);
    const [name, ...rest] = [...new Set(names)].sort();
    if (name === undefined) return fn();
    if (!/^[a-z0-9.-]+$/.test(name))
      throw new LanesError("lane_state", "Track ID must be a lowercase slug");
    this.prepare();
    const locks = join(this.dir, "locks");
    safe(locks);
    mkdirSync(locks, { recursive: true });
    const file = join(locks, `${name}.sqlite`);
    safe(file);
    const lock = new Database(file, { create: true });
    let held = false;
    try {
      lock.exec("PRAGMA busy_timeout=0");
      const deadline = Date.now() + waitMs;
      while (!held) {
        checkCancelled(this.signal);
        try {
          lock.exec("BEGIN IMMEDIATE");
          held = true;
        } catch (e) {
          if (!busy(e)) throw e;
          if (Date.now() >= deadline)
            throw new LanesError(
              "LOCK_TIMEOUT",
              `Timed out waiting for another command to finish with ${name}`,
            );
          await new Promise((r) => setTimeout(r, 25));
        }
      }
      return await this.holding(rest, fn, waitMs);
    } finally {
      if (held) lock.exec("ROLLBACK");
      lock.close();
    }
  }
  // Changes the newest state. Runs without waiting on anything else, so commands on other
  // tracks are held up only for the write. A change that throws writes nothing.
  update(change: (state: State) => void): State {
    checkCancelled(this.signal);
    this.prepare();
    safe(this.lock);
    safe(this.file);
    const mutex = new Database(this.lock, { create: true });
    let held = false;
    try {
      mutex.exec("PRAGMA busy_timeout=10000");
      try {
        mutex.exec("BEGIN IMMEDIATE");
        held = true;
      } catch (e) {
        if (!busy(e)) throw e;
        throw new LanesError("LOCK_TIMEOUT", "Timed out waiting for state lock");
      }
      const state = this.read();
      change(state);
      const value = JSON.stringify(state);
      decode(value);
      const db = new Database(this.file, { create: true });
      try {
        // Commands on other tracks read without the mutex.
        db.exec("PRAGMA busy_timeout=10000");
        db.exec("PRAGMA synchronous=FULL");
        db.exec(
          "CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL)",
        );
        db.exec("BEGIN IMMEDIATE");
        db.query(
          "INSERT INTO state(id,value) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value",
        ).run(value);
        db.exec("COMMIT");
      } finally {
        db.close();
      }
      return state;
    } finally {
      if (held) mutex.exec("ROLLBACK");
      mutex.close();
    }
  }
  private prepare(): void {
    safe(this.dir);
    mkdirSync(this.dir, { recursive: true });
    safe(this.dir);
  }
}
const busy = (e: unknown) => /locked|busy/i.test(String(e));
