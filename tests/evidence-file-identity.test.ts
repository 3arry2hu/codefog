import { execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { analyzeRepository } from "../src/analyzer.js";
import { analyzeTestAstEvidence, lookupFunctionAstEvidence } from "../src/ast-evidence.js";

describe("TS/JS evidence identity across source files", () => {
  it.each([
    ["direct import", "../src/a.js", "normalize", 1],
    ["named re-export", "../src/index.js", "normalize", 0],
    ["renamed re-export", "../src/index.js", "clean as normalize", 0],
  ] as const)("%s never lends assertions to an unrelated same-named function", async (_label, module, binding, expectedA) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "codefog-identity-"));
    try {
      await fs.mkdir(path.join(root, "src"));
      await fs.mkdir(path.join(root, "tests"));
      await fs.mkdir(path.join(root, "coverage"));
      await fs.writeFile(path.join(root, "package.json"), '{"type":"module"}\n');
      await fs.writeFile(path.join(root, "src/a.js"), [
        "export function normalize(value) {",
        "  return value.trim();",
        "}",
      ].join("\n"));
      await fs.writeFile(path.join(root, "src/b.js"), [
        "function lower(value) {",
        "  return value.toLowerCase();",
        "}",
        "export function normalize(value) {",
        "  return lower(value);",
        "}",
      ].join("\n"));
      await fs.writeFile(path.join(root, "src/index.js"), [
        "export { normalize } from './a.js';",
        "export { normalize as clean } from './a.js';",
      ].join("\n"));
      await fs.writeFile(path.join(root, "tests/normalize.test.js"), [
        "import { test } from 'node:test';",
        "import assert from 'node:assert/strict';",
        `import { ${binding} } from '${module}';`,
        "import { normalize as other } from '../src/b.js';",
        // Setup executes B and its helper; there is intentionally no assertion about either.
        "other('ABC');",
        "test('trims whitespace', () => {",
        "  assert.equal(normalize(' x '), 'x');",
        "});",
      ].join("\n"));
      execFileSync(process.execPath, [
        "--test", "--experimental-test-coverage", "--test-reporter=lcov",
        "--test-reporter-destination=coverage/lcov.info", "tests/normalize.test.js",
      ], { cwd: root, stdio: "pipe" });

      const ast = await analyzeTestAstEvidence(root);
      expect(lookupFunctionAstEvidence(ast, "src/a.js", "normalize")?.assertionsOnOutcome ?? 0).toBe(expectedA);
      expect(lookupFunctionAstEvidence(ast, "src/b.js", "normalize")).toBeUndefined();
      expect(lookupFunctionAstEvidence(ast, "src/b.js", "lower")).toBeUndefined();

      const report = await analyzeRepository({ rootDir: root });
      const a = report.files.find(f => f.path === "src/a.js")!.regions.find(r => r.symbol === "normalize")!;
      expect(a.assertionsOnOutcome).toBe(expectedA);
      expect(a.state).toBe(expectedA ? "verified" : "weak-evidence");
      const b = report.files.find(f => f.path === "src/b.js")!;
      for (const symbol of ["normalize", "lower"]) {
        const region = b.regions.find(r => r.symbol === symbol)!;
        expect(region.executedByTests).toBeGreaterThan(0);
        expect(region.assertionsOnOutcome).toBe(0);
        expect(region.state).toBe("weak-evidence");
      }
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("retains exact evidence when both same-named implementations are asserted", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "codefog-identity-exact-"));
    try {
      await fs.mkdir(path.join(root, "src"));
      await fs.mkdir(path.join(root, "tests"));
      for (const [file, body] of [["a", "return value.trim();"], ["b", "return value.toLowerCase();"]]) {
        await fs.writeFile(path.join(root, `src/${file}.js`), `export function normalize(value) { ${body} }\n`);
        await fs.writeFile(path.join(root, `tests/${file}.test.js`), [
          "import { test } from 'node:test';",
          "import assert from 'node:assert/strict';",
          `import { normalize as check } from '../src/${file}.js';`,
          `test('normalizes', () => { assert.equal(check(' A '), '${file === "a" ? "A" : " a "}'); });`,
        ].join("\n"));
      }
      const ast = await analyzeTestAstEvidence(root);
      expect(lookupFunctionAstEvidence(ast, "src/a.js", "normalize")?.testFiles).toEqual(["tests/a.test.js"]);
      expect(lookupFunctionAstEvidence(ast, "src/b.js", "normalize")?.testFiles).toEqual(["tests/b.test.js"]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
