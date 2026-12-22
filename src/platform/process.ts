import { spawn } from "node:child_process";
import { LanesError } from "../runtime";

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
