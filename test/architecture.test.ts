import { test, expect } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import ts from "typescript";

const within = (folder: string) => new RegExp(`^src/${folder}/[^/]+$`);
const runtime = /^src\/runtime$/,
  ports = within("ports"),
  platform = within("platform"),
  commands = within("commands"),
  adapters = /^src\/adapters(\/.*)?$/,
  tui = within("tui"),
  skill = /^src\/skill$/;

// Each entry names a module and the modules it may import.
const layers: [RegExp, RegExp[]][] = [
  [runtime, []],
  [ports, [runtime, ports]],
  [platform, [runtime, ports, platform]],
  [adapters, [runtime, ports, platform, adapters]],
  [/^src\/commands\/bootstrap$/, [runtime, ports, platform, commands, skill]],
  [commands, [runtime, ports, platform, commands]],
  [/^src\/core$/, [/^src\//]],
  [tui, [/^src\/core$/, runtime, tui]],
  [/^src\/cli$/, [/^src\/core$/, runtime, /^src\/tui$/, /^package\.json$/]],
  [skill, []],
];

// Packages stay out of the binary, and only one layer touches each outside resource.
const node = /^node:(crypto|fs|fs\/promises|path)$/;
const externals: [RegExp, RegExp[]][] = [
  [runtime, []],
  [ports, []],
  [skill, []],
  [tui, []],
  [platform, [node, /^node:(child_process|os|stream\/promises)$/, /^bun:sqlite$/]],
  [/^src\//, [node]],
];

function specifiers(source: string): (string | undefined)[] {
  const found: (string | undefined)[] = [];
  const literal = (node: ts.Node | undefined) =>
    node && ts.isStringLiteralLike(node) ? node.text : undefined;
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node)) found.push(literal(node.moduleSpecifier));
    else if (ts.isExportDeclaration(node) && node.moduleSpecifier)
      found.push(literal(node.moduleSpecifier));
    else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === "require"))
    )
      found.push(literal(node.arguments[0]));
    else if (ts.isImportTypeNode(node))
      found.push(
        ts.isLiteralTypeNode(node.argument)
          ? literal(node.argument.literal)
          : undefined,
      );
    else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    )
      found.push(literal(node.moduleReference.expression));
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("module.ts", source, ts.ScriptTarget.Latest, true));
  return found;
}

// Uses of loaders, the network and the provider setting, whatever syntax reaches them.
function names(source: string): Set<string> {
  const found = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node)) found.add(node.text);
    else if (ts.isStringLiteralLike(node)) found.add(JSON.stringify(node.text));
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("module.ts", source, ts.ScriptTarget.Latest, true));
  return found;
}

function violations(path: string, source: string): string[] {
  const module = path.replace(/\.ts$/, "");
  const used = names(source);
  const found: string[] = [];
  if (/sourdaw/i.test(source)) found.push(`${path}: names a project`);
  if (path.startsWith("src/commands/") && used.has('"github"'))
    found.push(`${path}: checks the provider`);
  if (used.has("require") || /^\/\/\/\s*<reference/m.test(source))
    found.push(`${path}: loads code outside an import`);
  if (!path.startsWith("src/adapters/") && used.has("fetch"))
    found.push(`${path}: uses the network`);
  const layer = layers.find(([pattern]) => pattern.test(module));
  if (!layer) return [...found, `${path}: not in the layer table`];
  for (const specifier of specifiers(source)) {
    if (specifier === undefined)
      found.push(`${path}: imports a computed specifier`);
    else if (module === "src/skill")
      found.push(`${path}: may not import ${specifier}`);
    else if (specifier.startsWith(".")) {
      const target = posix
        .join(posix.dirname(path), specifier)
        .replace(/\.ts$/, "");
      if (!layer[1].some((pattern) => pattern.test(target)))
        found.push(`${path}: may not import ${target}`);
    } else if (
      !externals
        .find(([pattern]) => pattern.test(module))![1]
        .some((pattern) => pattern.test(specifier))
    )
      found.push(`${path}: may not import ${specifier}`);
  }
  return found;
}

test("every source file respects the layer table", () => {
  const root = resolve(import.meta.dir, "..");
  const files = readdirSync(join(root, "src"), {
    recursive: true,
    encoding: "utf8",
  })
    .map((file) => `src/${file.replaceAll("\\", "/")}`)
    // Any other source file, such as .js or .tsx, is reported as unlisted.
    .filter((file) => /\.[^/]+$/.test(file));
  expect(files).toContain("src/adapters/github/host.ts");
  expect(
    files.flatMap((file) =>
      violations(file, readFileSync(join(root, file), "utf8")),
    ),
  ).toEqual([]);
});

test("reports a forbidden import", () => {
  const file = "src/commands/x.ts";
  expect(
    violations(file, 'import { a } from "../adapters/github/host";'),
  ).toEqual([`${file}: may not import src/adapters/github/host`]);
  expect(violations(file, 'export * from "../adapters";')).toEqual([
    `${file}: may not import src/adapters`,
  ]);
  expect(
    violations("src/ports/x.ts", 'import type { G } from "../platform/git";'),
  ).toEqual(["src/ports/x.ts: may not import src/platform/git"]);
  expect(violations("src/skill.ts", 'import "node:fs";')).toEqual([
    "src/skill.ts: may not import node:fs",
  ]);
});

test("reports packages, other loaders, the network and processes", () => {
  const file = "src/commands/x.ts";
  for (const specifier of ["/abs/src/adapters/index", "src/adapters", "left-pad", "node:child_process", "node:http"])
    expect(violations(file, `import "${specifier}";`)).toEqual([
      `${file}: may not import ${specifier}`,
    ]);
  for (const source of ["const q = require;", "import.meta.require(x);", '/// <reference path="x" />'])
    expect(violations(file, source)).toEqual([
      `${file}: loads code outside an import`,
    ]);
  expect(violations(file, "globalThis.fetch(url);")).toEqual([
    `${file}: uses the network`,
  ]);
  expect(violations("src/runtime.ts", 'import "node:fs";')).toEqual([
    "src/runtime.ts: may not import node:fs",
  ]);
  expect(violations("src/platform/git.ts", 'import "node:child_process";')).toEqual([]);
});

test("reports an unlisted file", () => {
  expect(violations("src/helpers.ts", "")).toEqual([
    "src/helpers.ts: not in the layer table",
  ]);
});

test("reports a dynamic import", () => {
  expect(
    violations("src/platform/x.ts", 'await import("../commands/context");'),
  ).toEqual(["src/platform/x.ts: may not import src/commands/context"]);
  expect(violations("src/platform/x.ts", "await import(name);")).toEqual([
    "src/platform/x.ts: imports a computed specifier",
  ]);
});

test("reports a provider check and a project name", () => {
  expect(
    violations("src/commands/x.ts", 'ctx.config.provider === "github";'),
  ).toEqual(["src/commands/x.ts: checks the provider"]);
  expect(
    violations("src/commands/x.ts", "ctx.host?.name === 'github';"),
  ).toEqual(["src/commands/x.ts: checks the provider"]);
  expect(violations("src/runtime.ts", "// Sourdaw")).toEqual([
    "src/runtime.ts: names a project",
  ]);
});
