import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { JSDOM } from "jsdom";
import { runCli } from "../src/cli.js";

describe("Ticket 5: Four-Level Progressive Disclosure Interactive Fog Map (.codefog/report.html)", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "codefog-t5-"));
    await fs.mkdir(path.join(tmpDir, "src", "payments"), { recursive: true });
    await fs.mkdir(path.join(tmpDir, "src", "utils"), { recursive: true });
    await fs.mkdir(path.join(tmpDir, "coverage"), { recursive: true });

    await fs.writeFile(
      path.join(tmpDir, "src", "payments", "charge.ts"),
      [
        "export function chargeCard(amount: number): number {",
        "  if (amount <= 0) {",
        "    return 0;",
        "  }",
        "  return amount;",
        "}",
      ].join("\n"),
      "utf8",
    );

    await fs.writeFile(
      path.join(tmpDir, "src", "utils", "math.ts"),
      [
        "export function add(a: number, b: number): number {",
        "  return a + b;",
        "}",
      ].join("\n"),
      "utf8",
    );

    await fs.mkdir(path.join(tmpDir, "tests"), { recursive: true });
    await fs.writeFile(path.join(tmpDir, "tests", "math.test.ts"),
      "import { add } from '../src/utils/math.js';\nit('adds', () => expect(add(1, 2)).toBe(3));");
    const lcovContent = [
      "TN:",
      "SF:src/payments/charge.ts",
      "FN:1,chargeCard",
      "FNF:1",
      "FNH:0",
      "FNDA:0,chargeCard",
      "DA:1,0",
      "DA:2,0",
      "DA:3,0",
      "DA:5,0",
      "LF:4",
      "LH:0",
      "end_of_record",
      "TN:",
      "SF:src/utils/math.ts",
      "FN:1,add",
      "FNF:1",
      "FNH:1",
      "FNDA:1,add",
      "DA:1,1",
      "DA:2,1",
      "LF:2",
      "LH:2",
      "end_of_record",
    ].join("\n");
    await fs.writeFile(path.join(tmpDir, "coverage", "lcov.info"), lcovContent, "utf8");
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("writes zero-external-dependency .codefog/report.html with 4-level progressive disclosure, OKLCH slate palette + #BD4900, collapsed verified zones, and Copy as task for agent", async () => {
    const logs: string[] = [];
    const exitCode = await runCli(["--root", tmpDir, "--fail-on", "none"], {
      stdout: (s) => logs.push(s),
      stderr: (s) => logs.push(s),
    });
    expect(exitCode).toBe(0);

    const htmlPath = path.join(tmpDir, ".codefog", "report.html");
    const html = await fs.readFile(htmlPath, "utf8");

    // 1. Zero external runtime dependencies (no external <script src="http..."> or <link href="http...">)
    expect(html).not.toMatch(/<script[^>]+src=["']https?:/i);
    expect(html).not.toMatch(/<link[^>]+href=["']https?:/i);

    // 2. Five-state OKLCH color palette + Fog Returned warning orange (#BD4900) + RETURNED badge
    expect(html).toContain("#EBEFF4");
    expect(html).toContain("#BCCCE2");
    expect(html).toContain("#6E88AA");
    expect(html).toContain("#1D3656");
    expect(html).toContain("#BD4900");
    expect(html).toContain("RETURNED");

    // 3. Four-Level Progressive Disclosure navigation & views
    expect(html).toContain("Level 1: Repository");
    expect(html).toContain("Level 2: Module");
    expect(html).toContain("Level 3: File Map");
    expect(html).toContain("Level 4: Source & Evidence");

    // 4. Collapsed verified files / modules section & Copy as task for agent button
    expect(html).toContain("verified files collapsed");
    expect(html).toContain("Copy as task for agent");
    expect(html).toContain("npx @barryzhu/codefog verify");
  });

  async function openReport(...args: string[]) {
    const code = await runCli(["--root", tmpDir, "--fail-on", "none", ...args], {
      stdout: () => {}, stderr: () => {},
    });
    expect(code).toBe(0);
    // Only execute reports generated from this test's controlled fixture.
    return JSDOM.fromFile(path.join(tmpDir, ".codefog", "report.html"), { runScripts: "dangerously" });
  }

  it("opens only the selected module's files and returns to the full module list", async () => {
    await fs.writeFile(path.join(tmpDir, "README.md"), "# Guide\n\nSee `missing.md`.\n");
    await fs.copyFile(path.join(tmpDir, "src/utils/math.ts"), path.join(tmpDir, "src/utils/math2.ts"));
    await fs.writeFile(path.join(tmpDir, "tests", "math2.test.ts"),
      "import { add } from '../src/utils/math2.js';\nit('adds', () => expect(add(1, 2)).toBe(3));");
    await fs.appendFile(path.join(tmpDir, "coverage/lcov.info"),
      "\nSF:src/utils/math2.ts\nFN:1,add\nFNDA:1,add\nDA:1,1\nDA:2,1\nend_of_record\n");
    const dom = await openReport("--docs");
    try {
      const doc = dom.window.document;
      const select = (module: string) => doc.querySelector<HTMLElement>(`#l1-modules [data-module="${module}"]`)!.click();
      const moduleView = doc.querySelector("#view-level-2")!;
      select("src/payments");
      const file = [...moduleView.querySelectorAll("button")].find(b => b.textContent === "src/payments/charge.ts");
      expect(file).toBeDefined();
      expect(moduleView.textContent).not.toContain("src/utils/math.ts");
      file!.click();
      expect(doc.querySelector("#l4-file-title")?.textContent).toContain("src/payments/charge.ts");

      doc.querySelector<HTMLButtonElement>('.nav-btn[data-level="2"]')!.click();
      const all = doc.querySelector<HTMLElement>("#l2-submodules")!;
      expect(all.closest(".hidden")).toBeNull();
      all.querySelector<HTMLElement>('[data-module="src/utils"]')!.click();
      const verified = moduleView.querySelector("details")!;
      expect(verified.open).toBe(false);
      expect(verified.querySelector("summary")?.textContent).toMatch(/2 verified files/i);
      verified.querySelector("summary")!.click();
      [...verified.querySelectorAll("button")].find(b => b.textContent === "src/utils/math.ts")!.click();
      expect(doc.querySelector("#l4-file-title")?.textContent).toContain("src/utils/math.ts");
      expect(doc.querySelector("#l4-findings")?.textContent).not.toContain("chargeCard");

      select("docs");
      const readme = [...moduleView.querySelectorAll("button")].find(b => b.textContent === "README.md");
      expect(readme).toBeDefined();
      readme!.click();
      expect(doc.querySelector("#l4-source-table")?.textContent).toContain("missing.md");
    } finally {
      dom.window.close();
    }
  });

  it("distinguishes a source module named docs from the document module", async () => {
    await fs.mkdir(path.join(tmpDir, "docs"));
    await fs.writeFile(path.join(tmpDir, "docs/example.ts"), "export const example = 1;");
    await fs.writeFile(path.join(tmpDir, "README.md"), "See `missing.md`.");
    const dom = await openReport("--docs");
    try {
      const doc = dom.window.document;
      const rows = [...doc.querySelectorAll<HTMLElement>('#l1-modules [data-module="docs"]')];
      expect(rows).toHaveLength(2);
      const code = rows.find(row => row.querySelector("button")?.textContent?.includes("(code)"))!;
      const docs = rows.find(row => row.querySelector("button")?.textContent?.includes("(documents)"))!;
      code.click();
      const files = doc.querySelector("#l2-files")!;
      expect(files.textContent).toContain("docs/example.ts");
      expect(files.textContent).not.toContain("README.md");
      docs.click();
      expect(files.textContent).toContain("README.md");
      expect(files.textContent).not.toContain("docs/example.ts");
    } finally {
      dom.window.close();
    }
  });

  it("opens and copies the selected occurrence when two methods have the same finding ID", async () => {
    await fs.writeFile(path.join(tmpDir, "src/payments/twins.ts"), [
      "export class A {", "  run() { return 1; }", "}",
      "export class B {", "  run() { return 2; }", "}",
    ].join("\n"));
    const dom = await openReport();
    try {
      const doc = dom.window.document;
      const rows = [...doc.querySelectorAll<HTMLElement>('.tf-row[data-file="src/payments/twins.ts"]')];
      expect(rows).toHaveLength(2);
      expect(rows[0]!.dataset.finding).toBe(rows[1]!.dataset.finding);
      rows[1]!.querySelector("button")!.click();
      const task = rows[1]!.querySelector("textarea")!.value;
      rows[1]!.click();
      const detail = doc.querySelector("#l4-finding-detail")!;
      detail.querySelector("button")!.click();
      expect(detail.querySelector("textarea")!.value).toBe(task);
      expect(doc.querySelectorAll("#l4-findings .active")).toHaveLength(1);
    } finally {
      dom.window.close();
    }
  });

  it("confirms a completed copy and offers the same task for manual copying on failure", async () => {
    const dom = await openReport();
    try {
      const { document: doc, navigator } = dom.window;
      const row = doc.querySelector<HTMLElement>(".tf-row")!;
      const button = row.querySelector("button")!;
      let copied = "";
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      const setClipboard = (value: unknown) => Object.defineProperty(navigator, "clipboard", { value, configurable: true });
      setClipboard({ writeText: (text: string) => { copied = text; return pending; } });
      button.click();
      expect(button.textContent).not.toBe("Copied!");
      finish();
      await vi.waitFor(() => expect(button.textContent).toBe("Copied!"));
      expect(copied).toContain(row.dataset.finding);
      expect(copied).toContain("**Acceptance Check**:");

      row.click();
      const detail = doc.querySelector("#l4-finding-detail")!;
      const detailButton = detail.querySelector("button")!;
      for (const clipboard of [undefined, { writeText: async () => { throw new Error("Permission denied"); } }]) {
        setClipboard(clipboard);
        detailButton.click();
        await vi.waitFor(() => expect(detail.querySelector("textarea")?.value).toBe(copied));
        expect(detailButton.textContent).not.toBe("Copied!");
        expect(detail.querySelectorAll("textarea")).toHaveLength(1);
      }
    } finally {
      dom.window.close();
    }
  });

  it("omits optional overlays when neither --docs nor external reports are passed", async () => {
    const repoDir = path.join(tmpDir, "tiny-repo");
    await fs.mkdir(path.join(repoDir, "src"), { recursive: true });
    await fs.mkdir(path.join(repoDir, "coverage"), { recursive: true });

    await fs.writeFile(
      path.join(repoDir, "src", "math.ts"),
      "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
      "utf8",
    );
    await fs.writeFile(
      path.join(repoDir, "coverage", "lcov.info"),
      [
        "TN:",
        "SF:src/math.ts",
        "FN:1,add",
        "FNF:1",
        "FNH:1",
        "FNDA:1,add",
        "DA:1,1",
        "DA:2,1",
        "LF:2",
        "LH:2",
        "end_of_record",
      ].join("\n"),
      "utf8",
    );

    const exitCode = await runCli(["--root", repoDir, "--fail-on", "none"], {
      stdout: () => {},
      stderr: () => {},
    });
    expect(exitCode).toBe(0);

    const rawHtml = await fs.readFile(path.join(repoDir, ".codefog", "report.html"), "utf8");
    const html = rawHtml.replace(
      /"generatedAt":"[^"]+"/,
      '"generatedAt":"2026-01-01T00:00:00.000Z"',
    );

    // Must not contain any external overlay or doc claim code when neither flag is enabled
    expect(html).not.toContain("externalIssues");
    expect(html).not.toContain("External Overlay");
    expect(html).not.toContain("externalByLine");
    expect(html).not.toContain("docClaims");
    expect(html).not.toContain("Doc Trust Score");
    expect(html).toContain(
      "return '<tr class=\"line-' + st + '\"><td class=\"ln-col\" data-ln=\"' + ln + '\">' + ln + '</td><td>' + escaped + '</td></tr>' + mutantRows;",
    );
  });
});
