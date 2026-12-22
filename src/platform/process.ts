import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { finished } from "node:stream/promises";
import { checkCancelled, LanesError } from "../runtime";

// Variables that give access to the host. Repository code never needs them from Tracks.
export const isHostingToken = (name: string) =>
  /^((GH|GITHUB)_(ENTERPRISE_)?TOKEN|LANES_GITHUB_TEST_TOKEN)$/i.test(name);

// Runs a program without a shell and returns its first line of output. Its own messages are
// dropped, because they can hold secrets.
export function capture(
  [program, ...args]: readonly string[],
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(program!, args, {
      stdio: ["ignore", "pipe", "ignore"],
      signal,
    });
    const out: Buffer[] = [];
    const failed = () =>
      reject(
        signal?.aborted
          ? new LanesError("CANCELLED", "Operation cancelled")
          : new LanesError("COMMAND_FAILED", `${program} did not succeed`),
      );
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.on("error", failed);
    child.on("close", (code) =>
      code === 0
        ? resolve(Buffer.concat(out).toString("utf8").split(/\r?\n/)[0]!.trim())
        : failed(),
    );
  });
}

export type Finished = {
  // Null when the program was stopped or could not start.
  code: number | null;
  timedOut: boolean;
  durationMs: number;
  outputDigest: string;
  // The end of the output. The log has all of it.
  tail: string;
};
// Runs a program from policy on repository content, without access to the host.
export async function execute(
  [program, ...args]: readonly string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    input: string;
    timeoutMs: number;
    log: string;
    signal?: AbortSignal;
  },
): Promise<Finished> {
  checkCancelled(options.signal);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !isHostingToken(name)),
  );
  const windows = process.platform === "win32";
  const started = performance.now();
  const digest = createHash("sha256");
  const log = createWriteStream(options.log, { mode: 0o600 });
  // A log that cannot be written must not change the result.
  log.on("error", () => {});
  let tail = Buffer.alloc(0);
  const take = (chunk: Buffer) => {
    digest.update(chunk);
    log.write(chunk);
    tail = Buffer.concat([tail, chunk]).subarray(-4000);
  };
  let timedOut = false;
  const code = await new Promise<number | null>((resolve) => {
    const child = spawn(program!, args, {
      cwd: options.cwd,
      env: { ...env, ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
      // Its own process group, so that what it started stops with it.
      detached: !windows,
    });
    const stop = () => {
      try {
        if (!child.pid) return;
        if (windows)
          spawn("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
            stdio: "ignore",
          }).on("error", () => child.kill());
        else process.kill(-child.pid, "SIGKILL");
      } catch {}
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, options.timeoutMs);
    options.signal?.addEventListener("abort", stop);
    const settle = (result: number | null) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", stop);
      resolve(result);
    };
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", (error) => {
      take(Buffer.from(`${error.message}\n`));
      settle(null);
    });
    child.on("close", settle);
    child.on("exit", (result) => {
      clearTimeout(timer);
      // Something it left running can hold the output open for as long as it likes.
      if (!windows) stop();
      setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        settle(result);
      }, 1000).unref();
    });
    // A program that ignores its input may close it early.
    child.stdin.on("error", () => {});
    child.stdin.end(options.input);
  });
  log.end();
  await finished(log).catch(() => {});
  checkCancelled(options.signal);
  return {
    code: timedOut ? null : code,
    timedOut,
    durationMs: Math.round(performance.now() - started),
    outputDigest: digest.digest("hex"),
    tail: tail.toString("utf8"),
  };
}
