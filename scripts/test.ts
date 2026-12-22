import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";

// Each file gets its own process: the suite starts thousands of Git processes, and Bun has
// crashed on Windows when one process ran them all. Two at a time keeps slow runners honest.
const files = readdirSync("test")
  .filter((file) => file.endsWith(".test.ts"))
  .sort();
if (!files.length) throw new Error("No test files found");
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
