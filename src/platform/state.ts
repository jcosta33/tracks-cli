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
export type Lane = {
  id: string;
  branch: string;
  path: string;
  owner: string;
  parent?: string;
  target: Target;
  phase: "active" | "merged" | "cleaned";
  publication?: Publication;
  merged?: { head: string; result: string };
  reviews: Receipt[];
};
export type Pending = {
  kind:
    | "open"
    | "sync"
    | "publish"
    | "ready"
    | "review"
    | "merge"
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
  rejectionStatus?: 401 | 403 | 404 | 422;
  mergeStrategy?: "merge" | "squash" | "rebase";
};
export type State = {
  version: 1;
  lanes: Record<string, Lane>;
  pending?: Pending;
};
function safe(path: string): void {
  if (existsSync(path) && lstatSync(path).isSymbolicLink())
    throw new LanesError("UNSAFE_PATH", "Symlink in state storage");
}
const empty = (): State => ({
  version: 1,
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
function decode(raw: string): State {
  try {
    const x: unknown = JSON.parse(raw);
    if (!x || typeof x !== "object" || Array.isArray(x)) throw 0;
    const s = x as Record<string, unknown>;
    if (
      s.version !== 1 ||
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
        !["active", "merged", "cleaned"].includes(String(l.phase)) ||
        !l.target ||
        typeof l.target !== "object" ||
        typeof (l.target as Record<string, unknown>).ref !== "string" ||
        typeof (l.target as Record<string, unknown>).sha !== "string" ||
        !Array.isArray(l.reviews)
      )
        throw 0;
      if (l.parent !== undefined && typeof l.parent !== "string") throw 0;
      if (l.publication !== undefined && !publication(l.publication)) throw 0;
      if (
        l.merged !== undefined &&
        (!object(l.merged) ||
          typeof l.merged.head !== "string" ||
          typeof l.merged.result !== "string")
      )
        throw 0;
      if (!l.reviews.every(receipt)) throw 0;
      lanes[id] = value as Lane;
    }
    if (
      s.pending !== undefined &&
      (!s.pending ||
        typeof s.pending !== "object" ||
        Array.isArray(s.pending) ||
        ![
          "open",
          "sync",
          "publish",
          "ready",
          "review",
          "merge",
          "cleanup",
        ].includes(String((s.pending as Record<string, unknown>).kind)) ||
        typeof (s.pending as Record<string, unknown>).laneId !== "string")
    )
      throw 0;
    if (object(s.pending)) {
      const p = s.pending;
      if (p.before !== undefined && typeof p.before !== "string") throw 0;
      for (const key of ["scopeDigest", "pushDigest"]) {
        if (
          p[key] !== undefined &&
          (typeof p[key] !== "string" ||
            !/^[a-f0-9]{64}$/.test(p[key] as string))
        )
          throw 0;
      }
      if (
        p.priorTip !== undefined &&
        p.priorTip !== null &&
        (typeof p.priorTip !== "string" ||
          !/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(p.priorTip))
      )
        throw 0;
      if (
        p.rejectionStatus !== undefined &&
        (typeof p.rejectionStatus !== "number" ||
          ![401, 403, 404, 422].includes(p.rejectionStatus))
      )
        throw 0;
      if (
        p.mergeStrategy !== undefined &&
        !["merge", "squash", "rebase"].includes(String(p.mergeStrategy))
      )
        throw 0;
      if (p.operationId !== undefined && typeof p.operationId !== "string")
        throw 0;
      if (p.publication !== undefined && !publication(p.publication)) throw 0;
      if (p.receipt !== undefined && !receipt(p.receipt)) throw 0;
      if (
        p.target !== undefined &&
        (!object(p.target) ||
          typeof p.target.ref !== "string" ||
          typeof p.target.sha !== "string")
      )
        throw 0;
    }
    return {
      version: 1,
      lanes,
      ...(s.pending === undefined ? {} : { pending: s.pending as Pending }),
    };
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
  async locked<T>(
    fn: (state: State, save: () => void) => Promise<T>,
  ): Promise<T> {
    checkCancelled(this.signal);
    safe(this.dir);
    mkdirSync(this.dir, { recursive: true });
    safe(this.dir);
    safe(this.lock);
    safe(this.file);
    const mutex = new Database(this.lock, { create: true });
    let held = false;
    try {
      mutex.exec("PRAGMA busy_timeout=0");
      const deadline = Date.now() + 10000;
      while (!held) {
        checkCancelled(this.signal);
        try {
          mutex.exec("BEGIN IMMEDIATE");
          held = true;
        } catch (e) {
          if (!String(e).includes("locked") && !String(e).includes("busy"))
            throw e;
          if (Date.now() >= deadline)
            throw new LanesError(
              "LOCK_TIMEOUT",
              "Timed out waiting for state lock",
            );
          await new Promise((r) => setTimeout(r, 25));
        }
      }
      const state = this.read();
      const save = () => {
        checkCancelled(this.signal);
        const db = new Database(this.file, { create: true });
        try {
          db.exec("PRAGMA synchronous=FULL");
          db.exec(
            "CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL)",
          );
          const value = JSON.stringify(state);
          decode(value);
          db.exec("BEGIN IMMEDIATE");
          db.query(
            "INSERT INTO state(id,value) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value",
          ).run(value);
          db.exec("COMMIT");
        } finally {
          db.close();
        }
      };
      return await fn(state, save);
    } finally {
      if (held) mutex.exec("ROLLBACK");
      mutex.close();
    }
  }
}
