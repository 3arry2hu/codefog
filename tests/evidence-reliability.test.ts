import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { loadCoverageRecords } from "../src/lcov.js";
import { analyzeRepository } from "../src/analyzer.js";
import { verifyTargetWithMutants } from "../src/verify.js";
import { runCli } from "../src/cli.js";

let root: string;
async function write(rel: string, content: string) {
  const abs = path.join(root, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, content);
}
const source = "export function value(): number { return 42; }\n";
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), "codefog-reliability-")); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

describe("coverage provenance", () => {
  it("unions compatible overlapping reports in either order, without duplicating branches", async () => {
    await write("src/a.ts", "export function a(x: boolean) {\n  return x ? 1 : 0;\n}\n");
    await write("a.info", "SF:src/a.ts\nFN:1,a\nFNDA:1,a\nDA:1,1\nDA:2,0\nBRDA:2,0,0,1\nBRDA:2,0,1,0\nend_of_record\n");
    await write("b.info", "SF:src/a.ts\nFN:1,a\nFNDA:1,a\nDA:1,0\nDA:2,1\nBRDA:2,0,0,0\nBRDA:2,0,1,1\nend_of_record\n");
    for (const paths of [["a.info", "b.info"], ["b.info", "a.info"]]) {
      const { records } = await loadCoverageRecords(root, paths);
      const rec = records.get("src/a.ts")!;
      expect(rec.linesFound).toBe(2);
      expect(rec.linesHit).toBe(2);
      expect(rec.branchesFound).toBe(2);
      expect(rec.branchesHit).toBe(2);
      expect(rec.functions).toHaveLength(1);
    }
  });

  it("does not let a newer disjoint report hide an older report's stale source", async () => {
    await write("src/a.ts", source);
    await write("src/b.ts", source);
    await write("a.info", "SF:src/a.ts\nDA:1,1\nend_of_record\n");
    await write("b.info", "SF:src/b.ts\nDA:1,1\nend_of_record\n");
    for (const [file, seconds] of [["src/a.ts", 20], ["src/b.ts", 40], ["a.info", 10], ["b.info", 50]] as const) {
      await fs.utimes(path.join(root, file), seconds, seconds);
    }
    const result = await loadCoverageRecords(root, ["a.info", "b.info"]);
    expect(result.warnings.join("\n")).toMatch(/a\.info.*older than src\/a\.ts/);
    expect(result.warnings.join("\n")).not.toContain("older than src/b.ts");
  });
});

describe("evidence must be observed", () => {
  it("does not invent an outcome assertion when no recognized tests exist", async () => {
    await write("src/value.ts", source);
    await write("coverage/lcov.info", "SF:src/value.ts\nDA:1,1\nend_of_record\n");
    const report = await analyzeRepository({ rootDir: root });
    expect(report.files[0]?.regions[0]?.assertionsOnOutcome).toBe(0);
    expect(report.files[0]?.regions[0]?.state).toBe("weak-evidence");
    expect(report.summary.locByState.verified).toBe(0);
  });
});

describe("verify reliability", () => {
  async function fixture() {
    await write("src/value.ts", source);
    await write("tests/value.test.ts", "import { value } from '../src/value.js';\nit('returns value', () => expect(value()).toBe(42));\n");
  }
  it("does not count a signal-terminated mutant as killed", async () => {
    await fixture();
    await write("runner.mjs", `import fs from "node:fs";
if (fs.readFileSync("src/value.ts", "utf8") !== ${JSON.stringify(source)}) process.kill(process.pid, "SIGTERM");
`);
    const result = await verifyTargetWithMutants({ rootDir: root, targetFile: "src/value.ts", mutants: true, testCmd: "node runner.mjs" });
    expect(result.passed).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.killedMutants).toBe(0);
    expect(result.survivingMutants).toEqual([]);
    expect(result.summary).toContain("0 mutant(s) survived");
    expect(result.summary).toContain("Inconclusive mutant");
  });
  it("does not verify when all generated mutants are invalid", async () => {
    await fixture();
    await write("runner.mjs", `import fs from "node:fs";
if (fs.readFileSync("src/value.ts", "utf8") !== ${JSON.stringify(source)}) { console.error("syntax error: invalid mutant"); process.exit(1); }
`);
    const result = await verifyTargetWithMutants({ rootDir: root, targetFile: "src/value.ts", mutants: true, testCmd: "node runner.mjs" });
    expect(result.passed).toBe(false);
    expect(result.killedMutants).toBe(0);
    expect(result.totalMutants).toBe(0);
    expect(result.exitCode).toBe(1);
    expect(result.summary).toContain("No valid mutants were evaluated");
    expect(result.survivingMutants).toEqual([]);
  });
  it("reports a baseline failure through the CLI without claiming a surviving mutant", async () => {
    await fixture();
    await write("runner.mjs", "process.exit(1);\n");
    const messages: string[] = [];
    const exit = await runCli(["verify", "src/value.ts", "--root", root, "--mutants", "--test-cmd", "node runner.mjs"], {
      stdout: msg => messages.push(msg), stderr: msg => messages.push(msg),
    });
    expect(exit).toBe(1);
    expect(messages.join("")).toContain("Baseline test command failed before mutation testing");
    expect(messages.join("")).not.toContain("Surviving mutant");
  });
  it("runs mutants in a copy and leaves the original source unchanged throughout", async () => {
    await fixture();
    await write("runner.mjs", `import fs from "node:fs";
const original = fs.readFileSync(${JSON.stringify(path.join(root, "src/value.ts"))}, "utf8");
if (original !== ${JSON.stringify(source)}) process.exit(0);
if (fs.readFileSync("src/value.ts", "utf8") !== original) process.exit(1);
`);
    const result = await verifyTargetWithMutants({ rootDir: root, targetFile: "src/value.ts", mutants: true, testCmd: "node runner.mjs" });
    expect(result.passed).toBe(true);
    expect(result.killedMutants).toBeGreaterThan(0);
    expect(await fs.readFile(path.join(root, "src/value.ts"), "utf8")).toBe(source);
  });
});

describe("strict and incomplete evidence", () => {
  it("distinguishes missing branch and mutation evidence; strict mode requires mutation results", async () => {
    await write("src/value.ts", "export function value(x: boolean) { return x ? 42 : 0; }\n");
    await write("tests/value.test.ts", "import { value } from '../src/value.js';\nit('returns value', () => expect(value(true)).toBe(42));\n");
    await write("coverage/lcov.info", "SF:src/value.ts\nDA:1,1\nend_of_record\n");
    const missing = await analyzeRepository({ rootDir: root });
    expect(missing.files[0]?.regions[0]).toMatchObject({ state: "weak-evidence", branchEvidence: "missing", mutationEvidence: "not-run" });
    await write("coverage/lcov.info", "SF:src/value.ts\nDA:1,1\nBRDA:1,0,0,1\nBRDA:1,0,1,1\nend_of_record\n");
    const strict = await analyzeRepository({ rootDir: root, requireMutation: true });
    expect(strict.files[0]?.regions[0]).toMatchObject({ state: "weak-evidence", branchEvidence: "covered", mutationEvidence: "not-run" });
    await write("mutation.json", JSON.stringify({ files: { "src/value.ts": { mutants: [{
      id: "1", status: "Timeout", location: { start: { line: 1 }, end: { line: 1 } }
    }] } } }));
    const timedOut = await analyzeRepository({ rootDir: root, requireMutation: true, mutationReportPath: "mutation.json" });
    expect(timedOut.files[0]?.regions[0]).toMatchObject({ state: "weak-evidence", mutationEvidence: "not-killed" });
    expect(timedOut.summary.metrics.mutationScorePct).toBe(0);
  });

  it("rejects coverage-only CI with no matching source file", async () => {
    await write("src/value.ts", source);
    await write("coverage/lcov.info", "SF:src/deleted.ts\nDA:1,1\nend_of_record\n");
    const out: string[] = [];
    const code = await runCli([root, "--json", "--fail-on", "coverage-missing"], {
      stdout: () => {}, stderr: msg => out.push(msg),
    });
    expect(code).toBe(1);
    expect(out.join("")).toContain("Gate failed: coverage-missing");
  });

  it("does not refresh a direct test when only unrelated callbacks or comments change", async () => {
    const { execFileSync } = await import("node:child_process");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
    const commit = (message: string) => { git("add", "."); git("commit", "-m", message); };
    git("init", "-b", "main"); git("config", "user.email", "test@example.com"); git("config", "user.name", "Test");
    await write("src/value.ts", source);
    commit("source");
    const tests = "import { value } from '../src/value.js';\nit('value', () => expect(value()).toBe(42));\nit('other', () => expect(1).toBe(1));\n";
    await write("tests/value.test.ts", tests);
    commit("tests");
    await write("src/value.ts", source.replace("42", "43"));
    commit("change runtime");
    await write("tests/value.test.ts", tests.replace("expect(1).toBe(1)", "expect(2).toBe(2)").replace("expect(value())", "/* comment */ expect(value())"));
    commit("unrelated edit");
    await write("coverage/lcov.info", "SF:src/value.ts\nDA:1,1\nend_of_record\n");
    let report = await analyzeRepository({ rootDir: root });
    expect(report.files.find(f => f.path === "src/value.ts")?.regions[0]?.state).toBe("fog-returned");
    await write("tests/value.test.ts", tests.replace("toBe(42)", "toBe(43)"));
    commit("change actual expectation");
    report = await analyzeRepository({ rootDir: root });
    expect(report.files.find(f => f.path === "src/value.ts")?.regions[0]?.state).toBe("verified");
  });
});

it("refuses conflicting LCOV versions and checksums rather than merging mismatched evidence", async () => {
  await write("src/value.ts", source);
  await write("a.info", "SF:src/value.ts\nVER:rev-a\nDA:1,1,checksum-a\nend_of_record\n");
  await write("b.info", "SF:src/value.ts\nVER:rev-b\nDA:1,1,checksum-a\nend_of_record\n");
  await expect(loadCoverageRecords(root, ["a.info", "b.info"])).rejects.toThrow(/source versions/);
  await write("b.info", "SF:src/value.ts\nVER:rev-a\nDA:1,1,checksum-b\nend_of_record\n");
  await expect(loadCoverageRecords(root, ["b.info", "a.info"])).rejects.toThrow(/checksum/);
});

it("merges Go blocks by source coordinates rather than their report-local ordinals", async () => {
  await write("go.mod", "module example.com/app\n");
  await write("a.go", "package app\nfunc a() {\n println(1)\n println(2)\n}\n");
  await write("a.out", "mode: count\nexample.com/app/a.go:2.10,3.12 1 1\nexample.com/app/a.go:4.2,4.12 1 0\n");
  await write("b.out", "mode: count\nexample.com/app/a.go:4.2,4.12 1 1\nexample.com/app/a.go:2.10,3.12 1 0\n");
  const a = (await loadCoverageRecords(root, ["a.out", "b.out"])).records.get("a.go")!;
  const b = (await loadCoverageRecords(root, ["b.out", "a.out"])).records.get("a.go")!;
  expect(a.branchesHit).toBe(2);
  expect(a.branchesFound).toBe(2);
  expect(a.branches).toEqual(b.branches);
});

it("uses a conservative branch-hit lower bound for JaCoCo XML without branch IDs", async () => {
  await write("src/main/java/demo/A.java", "package demo; class A { int f(boolean x) { return x ? 1 : 0; } }\n");
  const xml = '<report><package name="demo"><sourcefile name="A.java"><line nr="1" ci="1" mi="0" cb="1" mb="1"/></sourcefile></package></report>';
  await write("a.xml", xml);
  await write("b.xml", xml);
  const rec = (await loadCoverageRecords(root, ["a.xml", "b.xml"])).records.get("src/main/java/demo/A.java")!;
  expect(rec.branchesFound).toBe(2);
  expect(rec.branchesHit).toBe(1);
});

it("exercises the strict mutation flag through the CLI entry point", async () => {
  await write("src/value.ts", source);
  await write("tests/value.test.ts", "import { value } from '../src/value.js';\nit('value', () => expect(value()).toBe(42));\n");
  await write("coverage/lcov.info", "SF:src/value.ts\nDA:1,1\nend_of_record\n");
  let output = "";
  const io = { stdout: (msg: string) => { output += msg; }, stderr: () => {} };
  expect(await runCli([root, "--json", "--fail-on", "any-fog"], io)).toBe(0);
  expect(JSON.parse(output).files[0].regions[0]).toMatchObject({ state: "verified", mutationEvidence: "not-run" });
  output = "";
  expect(await runCli([root, "--json", "--require-mutation", "--fail-on", "any-fog"], io)).toBe(1);
  expect(JSON.parse(output).files[0].regions[0]).toMatchObject({ state: "weak-evidence", mutationEvidence: "not-run" });
});
