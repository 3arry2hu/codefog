import * as fs from "node:fs/promises";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseCliArguments } from "./cli-options.js";
import { analyzeRepository, getPlainTerminalEvidence } from "./analyzer.js";
import { analyzeDocClaims } from "./doc-claims.js";
import { computeDiffComparison, resolveBaseRef, writePrCommentArtifacts } from "./diff-pr.js";
import { writeHtmlFogMap } from "./html-report.js";
import { installCodefogSkill } from "./skill-installer.js";
import { displayMetrics, displayReportPath, formatLevel1SummaryColor, renderArchitectureSummary } from "./terminal-summary.js";
import { verifyTargetWithMutants } from "./verify.js";
import type { CodefogReport } from "./types.js";

const execFileAsync = promisify(execFile);

export const MIN_SUPPORTED_NPM_MAJOR = 9;

export function detectOutdatedNpmVersion(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const rawVersion =
    env.CODEFOG_NPM_VERSION?.trim() ||
    /\bnpm\/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(env.npm_config_user_agent ?? "")?.[1];
  if (!rawVersion) return null;
  const major = Number.parseInt(rawVersion.split(".")[0] ?? "", 10);
  if (Number.isFinite(major) && major < MIN_SUPPORTED_NPM_MAJOR) {
    return rawVersion;
  }
  return null;
}

async function resolveOutdatedNpmVersion(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const fromEnv = detectOutdatedNpmVersion(env);
  if (fromEnv) return fromEnv;
  if (env.npm_config_user_agent || env.CODEFOG_NPM_VERSION || env.VITEST) {
    return null;
  }
  try {
    const { stdout } = await execFileAsync("npm", ["--version"], { timeout: 1500 });
    const ver = stdout.trim();
    const major = Number.parseInt(ver.split(".")[0] ?? "", 10);
    if (Number.isFinite(major) && major < MIN_SUPPORTED_NPM_MAJOR) {
      return ver;
    }
  } catch {
    // ignore if npm is not in PATH
  }
  return null;
}

export function formatOutdatedNpmWarning(version: string): string {
  return [
    `[codefog] Warning: Detected outdated npm/npx v${version} (< ${MIN_SUPPORTED_NPM_MAJOR}.0.0).`,
    `检测到当前使用的 npm/npx 版本较旧 (v${version} < ${MIN_SUPPORTED_NPM_MAJOR}.0.0)：旧版 npx (如 8.x) 会吞掉 --coverage 等命令行参数，且存在 @latest 缓存不更新问题。`,
    `请升级 npm/npx 至最新版本 (>= ${MIN_SUPPORTED_NPM_MAJOR}.0.0)：`,
    `  npm install -g npm@latest`,
    `（若暂时无法升级，请在包名后加上 '--' 传递参数：npx @barryzhu/codefog@latest -- --coverage coverage.out）`,
    "",
  ].join("\n");
}

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** ANSI-colored Level 1 summary; only bin.ts turns this on, for TTY stdout without NO_COLOR. */
  color?: boolean;
}

function openInDefaultBrowser(filePath: string): void {
  const opener =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "cmd"
        : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", filePath] : [filePath];
  try {
    const child = execFile(opener, args);
    child.unref();
  } catch {
    // Best-effort browser open in headless/CI environments
  }
}

export function formatLevel1Summary(report: CodefogReport, reportPath?: string): string {
  const { summary, repository } = report;
  const { modules, findings } = getPlainTerminalEvidence(report);
  const evidenceFindings = findings.filter((finding) => finding.subjectType !== "architecture");
  const unverifiedLoc = summary.totalLoc - summary.locByState.verified;
  const fogPct =
    summary.totalLoc > 0 ? Math.round((unverifiedLoc / summary.totalLoc) * 100) : 0;

  const metrics = displayMetrics(summary.metrics);
  const docTrustPart =
    summary.docTrustScore !== undefined
      ? ` | Doc Trust Score: ${summary.docTrustScore}/100`
      : "";

  const lines: string[] = [
    `codefog | ${repository.name} (${repository.branch} @ ${repository.commit})`,
    `Trust Score: ${summary.trustScore}/100${docTrustPart} | Files: ${summary.totalFiles} | LOC: ${summary.totalLoc} | Unverified (Fog): ${fogPct}%`,
    `Metrics: Line ${metrics.line} | Branch ${metrics.branch} | Checked ${metrics.checked} | Mutation ${metrics.mutation} | Pseudo-tested: ${metrics.pseudoTested} | Contested: ${summary.metrics.contestedOracles}`,
    `States: Returned=${summary.locByState["fog-returned"]} Fog=${summary.locByState.fog} Self-proof=${summary.locByState["self-proof-fog"]} Weak=${summary.locByState["weak-evidence"]} Verified=${summary.locByState.verified}`,
    ...(summary.docClaimsByState
      ? [
          `Doc Claims (${summary.totalDocClaims ?? 0}): Returned=${summary.docClaimsByState["fog-returned"]} Fog=${summary.docClaimsByState.fog} Weak=${summary.docClaimsByState["weak-evidence"]} Verified=${summary.docClaimsByState.verified}`,
        ]
      : []),
    "",
    "Modules by Fog:",
  ];

  for (const mod of modules) {
    lines.push(
      `  - ${mod.path}: Trust ${mod.trustScore}/100 | Risk ${mod.maxRiskScore} | Fog=${mod.locByState.fog} Weak=${mod.locByState["weak-evidence"]} Verified=${mod.locByState.verified}`,
    );
  }

  if (evidenceFindings.length > 0) {
    lines.push("", "Top Findings:");
    for (const f of evidenceFindings.slice(0, 5)) {
      lines.push(
        `  - [${f.id}] ${f.location.file}:${f.location.startLine}-${f.location.endLine} (${f.title}) | ${f.state} | risk ${f.riskScore}`,
      );
    }
  }

  if (report.architecture) lines.push(renderArchitectureSummary(report.architecture));
  if (reportPath) lines.push("", `Fog Map: ${displayReportPath(reportPath)}`);
  return lines.join("\n") + "\n";
}

function countLabel(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? "" : "s"}`;
}

export async function runCli(
  rawArgv: string[],
  io: CliIo = {
    stdout: (s) => process.stdout.write(s),
    stderr: (s) => process.stderr.write(s),
  },
): Promise<number> {
  try {
    const outdatedNpm = await resolveOutdatedNpmVersion(process.env);
    if (outdatedNpm) {
      io.stderr(formatOutdatedNpmWarning(outdatedNpm));
    }

    const { args, installing, verifying } = parseCliArguments(
      rawArgv,
      process.env.npm_command === "exec" && Boolean(process.env.npm_config_install_skill),
      (message) => io.stderr(message),
    );
    if (args.some(({ arg }) => arg === "--version" || arg === "-v")) {
      io.stdout("1.7.0\n");
      return 0;
    }
    if (args.some(({ arg }) => arg === "--help" || arg === "-h")) {
      io.stdout(
        [
          "codefog - Fog-first trust and risk map for TypeScript/JavaScript, Go, Rust, and Java repositories",
          "",
          "Usage:",
          "  codefog [rootDir] [options]",
          "  codefog verify <targetFile> [--lines start-end] [--mutants] [--oracle] [--test-cmd <cmd>] [--arch] [--arch-config <path>]",
          "  codefog install-skill [--agent <codex|claude-code|codebuddy|cursor|all>] [--global|-g]",
          "",
          "Options:",
          "  --coverage <path>     Path(s) to coverage file(s) (LCOV, Go coverprofile, JaCoCo XML; comma-separated or repeatable)",
          "  --lcov <path>         Alias for --coverage (default: auto-detects coverage/lcov.info, coverage.out, etc.)",
          "  --mutation-report <p> Path to mutation report (Stryker JSON, PITest XML, cargo-mutants JSON)",
          "  --stryker <path>      Alias for --mutation-report",
          "  --require-mutation    Require valid killed mutants for Verified",
          "  --expectations <path> Independent expectation manifest (default: oracles/expectations.json when present)",
          "  --defects <path>      Historical defect manifest (default: oracles/defects.json when present)",
          "  --docs                Scan Markdown & AI instruction files for Doc Claims and compute Doc Trust Score",
          "  --check-external-links Check external HTTP(S) links when --docs is enabled",
          "  --run-docs            Execute runnable code blocks in Markdown when --docs is enabled",
          "  --sarif <path>        Import SARIF 2.1.0 report(s) as external overlay (repeatable)",
          "  --knip <path>         Import Knip JSON report(s) as external overlay (repeatable)",
          "  --libyear <path>      Import libyear JSON report(s) as repository dependency overlay (repeatable)",
          "  --arch                Analyze static dependencies, architecture boundaries and Git co-change",
          "  --arch-config <path>  Use an Architecture Contract (auto-detects .codefog/architecture.json)",
          "  --diff <baseRef>      Compare against base git ref (e.g. origin/main)",
          "  --html <path>         Output path for interactive HTML Fog Map (default: .codefog/report.html)",
          "  --pr-comment [dir]    Write PR comment Markdown and SVG artifacts",
          "  --json                Output full JSON report to stdout",
          "  --open                Open HTML Fog Map in default browser",
          "  --fail-on <policies>  Comma-separated gates: returned, doc-returned, regression, any-fog, contested, arch-violation, coverage-missing, none (default: returned)",
          "  --install-skill [ag]  Install AI agent skill for codex, claude-code, codebuddy, cursor (default: all)",
          "  -g, --global          Install AI skill into user home directory (~/.cursor/skills, ~/.claude/skills, etc.)",
          "  -v, --version         Print version",
          "  -h, --help            Print help",
          "",
        ].join("\n"),
      );
      return 0;
    }

    if (installing) {
      let rootDir = process.cwd();
      let isGlobal = false;
      const agentSpecs: string[] = [];

      if (process.env.npm_command === "exec") {
        if (process.env.npm_config_global === "true") isGlobal = true;
        const envAgent = process.env.npm_config_agent || process.env.npm_config_target;
        if (envAgent && envAgent !== "true" && envAgent !== "false") {
          agentSpecs.push(envAgent);
        }
        const envInstallSkill = process.env.npm_config_install_skill;
        if (envInstallSkill && envInstallSkill !== "true" && envInstallSkill !== "false") {
          agentSpecs.push(envInstallSkill);
        }
      }

      for (const { arg, value } of args) {
        if (arg === "install-skill" || arg === "skill" || arg === "init-skill") {
          continue;
        }
        if (["--install-skill", "--agent", "--agents", "--target"].includes(arg)) {
          if (value) agentSpecs.push(value);
        } else if (arg === "--global" || arg === "-g") {
          isGlobal = true;
        } else if (arg === "--root") {
          rootDir = path.resolve(value);
        } else if (!arg.startsWith("-")) {
          agentSpecs.push(arg);
        }
      }

      const res = await installCodefogSkill({
        rootDir,
        agents: agentSpecs.length > 0 ? agentSpecs : undefined,
        global: isGlobal,
      });
      io.stdout(res.summary + "\n");
      return 0;
    }
    if (verifying) {
      let rootDir = process.cwd();
      let targetFile = "";
      let mutants = false;
      let startLine: number | undefined;
      let endLine: number | undefined;
      let testCmd: string | undefined;
      let allowSourceChange = false;
      let oracle = false;
      let expectationsPath: string | undefined;
      let defectsPath: string | undefined;
      let runDocs = false;
      let arch = false;
      let archConfigPath: string | undefined;

      if (process.env.npm_command === "exec") {
        if (process.env.npm_config_mutants === "true") mutants = true;
        if (process.env.npm_config_oracle === "true") oracle = true;
        if (process.env.npm_config_allow_source_change === "true") allowSourceChange = true;
        if (process.env.npm_config_run_docs === "true") runDocs = true;
        if (process.env.npm_config_arch === "true") arch = true;
        const envArchConfig = process.env.npm_config_arch_config;
        if (envArchConfig && envArchConfig !== "true" && envArchConfig !== "false") {
          archConfigPath = envArchConfig;
        }
        const envExpectations = process.env.npm_config_expectations;
        if (envExpectations && envExpectations !== "true" && envExpectations !== "false") {
          expectationsPath = envExpectations;
        }
        const envDefects = process.env.npm_config_defects;
        if (envDefects && envDefects !== "true" && envDefects !== "false") {
          defectsPath = envDefects;
        }
        const envLines = process.env.npm_config_lines;
        if (envLines && envLines !== "true" && envLines !== "false") {
          const [s, e] = envLines.split("-").map((n) => parseInt(n, 10));
          if (!Number.isNaN(s)) startLine = s;
          if (!Number.isNaN(e)) endLine = e;
          else if (startLine !== undefined) endLine = startLine;
        }
        const envTestCmd = process.env.npm_config_test_cmd;
        if (envTestCmd && envTestCmd !== "true" && envTestCmd !== "false") {
          testCmd = envTestCmd;
        }
      }

      for (const { arg, value } of args.slice(1)) {
        if (arg === "--mutants") {
          mutants = true;
        } else if (arg === "--oracle") {
          oracle = true;
        } else if (arg === "--expectations") {
          expectationsPath = value;
        } else if (arg === "--defects") {
          defectsPath = value;
        } else if (arg === "--allow-source-change") {
          allowSourceChange = true;
        } else if (arg === "--run-docs") {
          runDocs = true;
        } else if (arg === "--arch") {
          arch = true;
        } else if (arg === "--arch-config") {
          archConfigPath = value;
        } else if (arg === "--root") {
          rootDir = path.resolve(value);
        } else if (arg === "--lines") {
          const [s, e] = value.split("-").map((n) => parseInt(n, 10));
          if (!Number.isNaN(s)) startLine = s;
          if (!Number.isNaN(e)) endLine = e;
          else if (startLine !== undefined) endLine = startLine;
        } else if (arg === "--test-cmd") {
          testCmd = value;
        } else if (!arg.startsWith("-")) {
          if (!targetFile) {
            targetFile = arg;
          } else if (/^\d+(?:-\d+)?$/.test(arg) && startLine === undefined) {
            const [s, e] = arg.split("-").map((n) => parseInt(n, 10));
            if (!Number.isNaN(s)) startLine = s;
            if (!Number.isNaN(e)) endLine = e;
            else if (startLine !== undefined) endLine = startLine;
          } else if (!testCmd) {
            testCmd = arg;
          }
        }
      }

      if (!targetFile) {
        io.stderr("Error: codefog verify requires a <target> file path.\n");
        return 1;
      }

      const verifyRes = await verifyTargetWithMutants({
        rootDir,
        targetFile,
        mutants,
        startLine,
        endLine,
        testCmd,
        allowSourceChange,
        oracle,
        expectationsPath,
        defectsPath,
        runDocs,
        arch,
        archConfigPath,
      });

      if (verifyRes.passed) {
        io.stdout(verifyRes.summary + "\n");
      } else {
        io.stderr(verifyRes.summary + "\n");
      }
      return verifyRes.exitCode;
    }

    let rootDir = process.cwd();
    let lcovPath: string | undefined;
    const coveragePaths: string[] = [];
    let strykerPath: string | undefined;
    let mutationReportPath: string | undefined;
    let requireMutation = false;
    let diffBase: string | undefined;
    let htmlPath: string | undefined;
    let prCommentDir: string | undefined;
    let jsonMode = false;
    let openBrowser = false;
    let failOn = "returned";
    let expectationsPath: string | undefined;
    let defectsPath: string | undefined;
    let docsMode = false;
    let checkExternalLinks = false;
    let runDocs = false;
    let arch = false;
    let archConfigPath: string | undefined;
    const sarifPaths: string[] = [];
    const knipPaths: string[] = [];
    const libyearPaths: string[] = [];

    const positional: string[] = [];
    for (const { arg, value } of args) {
      if (arg === "--json") {
        jsonMode = true;
      } else if (arg === "--docs") {
        docsMode = true;
      } else if (arg === "--check-external-links") {
        checkExternalLinks = true;
      } else if (arg === "--run-docs") {
        runDocs = true;
      } else if (arg === "--arch") {
        arch = true;
      } else if (arg === "--arch-config") {
        archConfigPath = value;
      } else if (arg === "--root") {
        rootDir = path.resolve(value);
      } else if (arg === "--coverage") {
        coveragePaths.push(value);
      } else if (arg === "--lcov") {
        lcovPath = value;
      } else if (arg === "--require-mutation") {
        requireMutation = true;
      } else if (arg === "--mutation-report") {
        mutationReportPath = value;
      } else if (arg === "--stryker") {
        strykerPath = value;
      } else if (arg === "--expectations") {
        expectationsPath = value;
      } else if (arg === "--defects") {
        defectsPath = value;
      } else if (arg === "--sarif") {
        sarifPaths.push(value);
      } else if (arg === "--knip") {
        knipPaths.push(value);
      } else if (arg === "--libyear") {
        libyearPaths.push(value);
      } else if (arg === "--diff") {
        diffBase = value;
      } else if (arg === "--html") {
        htmlPath = value;
      } else if (arg === "--pr-comment") {
        prCommentDir = value || ".codefog";
      } else if (arg === "--open") {
        openBrowser = true;
      } else if (arg === "--fail-on") {
        failOn = value;
      } else if (!arg.startsWith("-")) {
        positional.push(arg);
      }
    }

    const validFailOnPolicies = new Set([
      "none",
      "returned",
      "doc-returned",
      "regression",
      "any-fog",
      "contested",
      "arch-violation",
      "coverage-missing",
    ]);

    // Recover options if `npm exec` / `npx` consumed `--<flag>=<val>` into `npm_config_*` env vars
    if (process.env.npm_command === "exec") {
      const envVal = (k: string): string | undefined => {
        const v = process.env[k];
        return v && v !== "true" && v !== "false" ? v : undefined;
      };
      const envCov = envVal("npm_config_coverage");
      if (envCov) coveragePaths.push(envCov);
      const envLcov = envVal("npm_config_lcov");
      if (envLcov && !lcovPath) lcovPath = envLcov;
      const envMut = envVal("npm_config_mutation_report");
      if (envMut && !mutationReportPath) mutationReportPath = envMut;
      const envStryker = envVal("npm_config_stryker");
      if (envStryker && !strykerPath) strykerPath = envStryker;
      const envExpectations = envVal("npm_config_expectations");
      if (envExpectations && !expectationsPath) expectationsPath = envExpectations;
      const envDefects = envVal("npm_config_defects");
      if (envDefects && !defectsPath) defectsPath = envDefects;
      const envSarif = envVal("npm_config_sarif");
      if (envSarif) sarifPaths.push(envSarif);
      const envKnip = envVal("npm_config_knip");
      if (envKnip) knipPaths.push(envKnip);
      const envLibyear = envVal("npm_config_libyear");
      if (envLibyear) libyearPaths.push(envLibyear);
      archConfigPath ??= envVal("npm_config_arch_config");
      const envDiff = envVal("npm_config_diff");
      if (envDiff && !diffBase) diffBase = envDiff;
      const envHtml = envVal("npm_config_html");
      if (envHtml && !htmlPath) htmlPath = envHtml;
      const envPr = process.env.npm_config_pr_comment;
      if (envPr && !prCommentDir) {
        prCommentDir = envPr === "true" ? ".codefog" : envPr;
      }
      const envFailOn = envVal("npm_config_fail_on");
      if (envFailOn) failOn = envFailOn;
      if (process.env.npm_config_json === "true") jsonMode = true;
      if (process.env.npm_config_open === "true") openBrowser = true;
      if (process.env.npm_config_docs === "true") docsMode = true;
      if (process.env.npm_config_check_external_links === "true") checkExternalLinks = true;
      if (process.env.npm_config_run_docs === "true") runDocs = true;
      if (process.env.npm_config_arch === "true") arch = true;
    }

    // Classify positional arguments so that `npm exec` / `npx` stripping `--coverage`,
    // `--mutation-report`, `--fail-on`, `--html`, or `--diff` never mistakes a file path for `rootDir`
    for (const pos of positional) {
      if (pos.split(",").every((policy) => validFailOnPolicies.has(policy.trim()))) {
        let isDir = false;
        try {
          isDir = (await fs.stat(path.resolve(rootDir, pos))).isDirectory();
        } catch {
          isDir = false;
        }
        if (!isDir) {
          failOn = pos;
          continue;
        }
      }

      if (
        /(?:outcomes\.json|mutation\.json|stryker\.json|mutations\.xml)$/i.test(pos) ||
        (/(?:mutant|mutation|stryker|pitest)/i.test(pos) && /\.(?:json|xml)$/i.test(pos))
      ) {
        mutationReportPath = pos;
        continue;
      }

      if (/\.html?$/i.test(pos)) {
        htmlPath = pos;
        continue;
      }

      if (/\.sarif(?:\.json)?$/i.test(pos) || /sarif.*\.(?:json|sarif)$/i.test(pos)) {
        sarifPaths.push(pos);
        continue;
      }

      if (/knip.*\.json$/i.test(pos)) {
        knipPaths.push(pos);
        continue;
      }

      if (/libyear.*\.json$/i.test(pos)) {
        libyearPaths.push(pos);
        continue;
      }

      if (
        /\.(?:out|info|lcov|cov|profdata)$/i.test(pos) ||
        /(?:coverage|lcov|jacoco).*\.(?:out|info|xml|txt|json)$/i.test(pos)
      ) {
        coveragePaths.push(pos);
        continue;
      }

      try {
        const st = await fs.stat(path.resolve(rootDir, pos));
        if (st.isFile()) {
          coveragePaths.push(pos);
        } else if (st.isDirectory()) {
          if (pos === ".codefog" || pos.endsWith("/.codefog")) {
            prCommentDir = pos;
          } else {
            rootDir = path.resolve(rootDir, pos);
          }
        }
      } catch {
        if (
          pos.startsWith("origin/") ||
          pos.startsWith("HEAD") ||
          pos === "main" ||
          pos === "master"
        ) {
          diffBase = pos;
        } else if (path.extname(pos)) {
          coveragePaths.push(pos);
        } else {
          rootDir = path.resolve(rootDir, pos);
        }
      }
    }

    const failPolicies = new Set(failOn.split(",").map((policy) => policy.trim()));
    const invalidPolicy = [...failPolicies].find((policy) => !validFailOnPolicies.has(policy));
    if (invalidPolicy !== undefined) {
      io.stderr(
        `Error: Invalid --fail-on policy '${invalidPolicy}'. Expected one of: ${[...validFailOnPolicies].join(", ")}.\n`,
      );
      return 1;
    }

    if (diffBase && !(await resolveBaseRef(rootDir, diffBase))) {
      io.stderr(
        `Error: --diff base ref '${diffBase}' could not be resolved to a commit. In GitHub Actions, set 'fetch-depth: 0' on actions/checkout; otherwise run 'git fetch origin <branch>' first.\n`,
      );
      return 1;
    }

    const report = await analyzeRepository({
      rootDir,
      arch,
      archConfigPath,
      coveragePath: coveragePaths.length > 0 ? coveragePaths : undefined,
      lcovPath,
      mutationReportPath,
      requireMutation,
      strykerPath,
      expectationsPath,
      defectsPath,
      diffBase,
      docs: docsMode || undefined,
      checkExternalLinks: checkExternalLinks || undefined,
      runDocs: runDocs || undefined,
      sarifPath: sarifPaths.length > 0 ? sarifPaths : undefined,
      knipPath: knipPaths.length > 0 ? knipPaths : undefined,
      libyearPath: libyearPaths.length > 0 ? libyearPaths : undefined,
    });

    for (const warning of report.warnings ?? []) {
      io.stderr(`[codefog] Warning: ${warning}\n`);
    }

    if (diffBase) {
      const diff = await computeDiffComparison(rootDir, diffBase, report, { archConfigPath });
      if (!diff) {
        io.stderr(
          `Error: --diff could not analyze base ref '${diffBase}': the commit has no tracked source files, or analyzing it failed.\n`,
        );
        return 1;
      }
      report.diff = diff;
    }

    if (prCommentDir) {
      await writePrCommentArtifacts(rootDir, prCommentDir, report);
    }

    if (jsonMode) {
      if (htmlPath || openBrowser) {
        const writtenHtml = await writeHtmlFogMap(rootDir, report, htmlPath);
        if (openBrowser) openInDefaultBrowser(writtenHtml);
      }
      io.stdout(JSON.stringify(report, null, 2) + "\n");
    } else {
      const writtenHtml = await writeHtmlFogMap(rootDir, report, htmlPath);
      if (openBrowser) openInDefaultBrowser(writtenHtml);
      io.stdout(io.color ? formatLevel1SummaryColor(report, writtenHtml) : formatLevel1Summary(report, writtenHtml));
    }

    const failGate = (policy: string, reason: string): number => {
      io.stderr(`Gate failed: ${policy} (${reason})\n`);
      return 1;
    };
    const { summary } = report;
    const returned = summary.locByState["fog-returned"];
    const violations = report.architecture?.boundaryViolations.filter(v => !v.baselined).length ?? 0;
    if (failPolicies.has("coverage-missing") && summary.metrics.coverageAvailable === false) {
      return failGate("coverage-missing", "no coverage report matched source files");
    }
    if (failPolicies.has("contested") && summary.metrics.contestedOracles > 0) {
      return failGate("contested", countLabel(summary.metrics.contestedOracles, "oracle contest"));
    }
    if (failPolicies.has("returned") && returned > 0) {
      return failGate("returned", countLabel(returned, "fog-returned line"));
    }
    if (failPolicies.has("arch-violation") && violations > 0) {
      return failGate("arch-violation", countLabel(violations, "active boundary violation"));
    }
    if (failPolicies.has("doc-returned")) {
      const counts = summary.docClaimsByState ?? (await analyzeDocClaims({
        rootDir,
        checkExternalLinks: checkExternalLinks || undefined,
        runDocs: runDocs || undefined,
      })).docClaimsByState;
      if (counts["fog-returned"] > 0) {
        return failGate("doc-returned", countLabel(counts["fog-returned"], "fog-returned doc claim"));
      }
    }
    if (failPolicies.has("regression")) {
      if (returned > 0) return failGate("regression", countLabel(returned, "fog-returned line"));
      if (report.diff?.coverageUpEvidenceDown) {
        return failGate("regression", "coverage increased while evidence weakened");
      }
      const weakened = report.diff?.weakenedFiles.length ?? 0;
      if (weakened > 0) return failGate("regression", countLabel(weakened, "weakened file"));
      const newViolations = report.diff?.newBoundaryViolations?.length ?? 0;
      if (newViolations > 0) return failGate("regression", countLabel(newViolations, "new boundary violation"));
    }
    if (failPolicies.has("any-fog")) {
      const loc = summary.locByState;
      const unverified = returned + loc.fog + loc["weak-evidence"] + loc["self-proof-fog"];
      if (unverified > 0) return failGate("any-fog", countLabel(unverified, "unverified line"));
    }
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.stderr(`Error: ${msg}\n`);
    return 1;
  }
}
