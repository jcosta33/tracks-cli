import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";

// Each file gets its own process: the suite starts thousands of Git processes, and Bun has
// crashed on Windows when one process ran them all. Two at a time keeps slow runners honest.
const found = readdirSync("test")
  .filter((file) => file.endsWith(".test.ts"))
  .sort();
if (!found.length) throw new Error("No test files found");
// The slowest first, so that no worker or shard is left with all of them.
const slow = ["hosted-flow", "base", "ready", "review", "publishing", "closing", "delivery"];
const rank = (file: string) => {
  const at = slow.indexOf(file.replace(".test.ts", ""));
  return at < 0 ? slow.length : at;
};
// "--shard 1/2" runs the first of two parts. Together the parts run every file once.
const [option, value = ""] = process.argv.slice(2);
const [, part, parts] = /^([1-9])\/([1-9])$/.exec(value) ?? [];
if (option !== undefined && (option !== "--shard" || !parts || Number(part) > Number(parts)))
  throw new Error("Usage: test.ts [--shard PART/PARTS]");
const files = found
  .sort((a, b) => rank(a) - rank(b))
  .filter((_, i) => !parts || i % Number(parts) === Number(part) - 1);
const failed: string[] = [];
const next = async (): Promise<void> => {
  const file = files.shift();
  if (!file) return;
  const output: Buffer[] = [];
  const passed = await new Promise<boolean>((done) => {
    const child = spawn(process.execPath, ["test", `./test/${file}`]);
    child.stdout.on("data", (chunk) => output.push(chunk));
    child.stderr.on("data", (chunk) => output.push(chunk));
    child.on("error", (error) => {
      output.push(Buffer.from(`${error.message}\n`));
      done(false);
    });
    child.on("close", (code) => done(code === 0));
  });
  process.stdout.write(Buffer.concat(output));
  if (!passed) failed.push(file);
  return next();
};
await Promise.all([next(), next()]);
if (failed.length) {
  console.error(`Failed: ${failed.join(", ")}`);
  process.exit(1);
}
