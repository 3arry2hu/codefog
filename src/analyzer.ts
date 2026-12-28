import * as fs from "node:fs/promises";
import * as path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { analyzeArchitecture, analyzeArchitectureGraph } from "./architecture.js";
import { loadArchitectureContract } from "./architecture-contract.js";
import { deriveModulePath } from "./path-utils.js";
import { CODEFOG_COMMAND } from "./cli-command.js";
import { loadCoverageRecords, type CoverageFileRecord } from "./lcov.js";
import { analyzeTestAstEvidence, lookupFunctionAstEvidence } from "./ast-evidence.js";
import { analyzeFileGitFreshness } from "./git-freshness.js";
import { getSpanMutationSummary, loadMutationReport, type ParsedMutationReport } from "./mutation.js";
import { assessSymbolOracle, lastCommitHash, loadOracleBundle } from "./oracle.js";
import { analyzeDocClaims } from "./doc-claims.js";
import { loadExternalOverlay, matchRegionExternalIssues } from "./external.js";
import { getLanguageAdapter, tsLanguageAdapter } from "./adapters/index.js";
import {
  computeRiskScore,
  computeTrustScore,
  createDeterministicFindingId,
  emptyLocByState,
  getDominantState,
  hasStructuralRisk,
  roundPct,
  STATE_EVIDENCE_RANK,
} from "./scoring.js";
import type {
  AnalyzeOptions,
  CodefogReport,
  DocClaim,
  DocFileSummary,
  EvidenceState,
  FileSummary,
  FileSymbolRegion,
  Finding,
  ModuleSummary,
} from "./types.js";

export { deriveModulePath } from "./path-utils.js";

const execFileAsync = promisify(execFile);

type TerminalEvidence = Pick<CodefogReport, "modules" | "findings">;
const plainTerminalEvidence = new WeakMap<CodefogReport, TerminalEvidence>();

export function getPlainTerminalEvidence(report: CodefogReport): TerminalEvidence {
  return plainTerminalEvidence.get(report) ?? report;
}

interface ParsedFunctionSpan {
  name: string;
  startLine: number;
  endLine: number;
  cyclomaticComplexity: number;
}

function formatLinePreview(lines: number[], maxShown = 8): string {
  if (lines.length <= maxShown) return lines.join(", ");
  return `${lines.slice(0, maxShown).join(", ")} (+${lines.length - maxShown} more)`;
}


async function readGitMeta(rootDir: string): Promise<{ branch: string; commit: string }> {
  try {
    const [branchRes, commitRes] = await Promise.all([
      execFileAsync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: rootDir }),
      execFileAsync("git", ["rev-parse", "--short", "HEAD"], { cwd: rootDir }),
    ]);
    return {
      branch: branchRes.stdout.trim() || "main",
      commit: commitRes.stdout.trim() || "0000000",
    };
  } catch {
    return { branch: "main", commit: "0000000" };
  }
}

export async function analyzeRepository(
  options: AnalyzeOptions,
  snapshotFiles?: ReadonlySet<string>,
): Promise<CodefogReport> {
  const rootDir = path.resolve(options.rootDir);
  const contract = await loadArchitectureContract(rootDir, options.archConfigPath);
  const architectureGraph = options.arch || contract
    ? await analyzeArchitectureGraph(rootDir, contract, snapshotFiles)
    : undefined;
  const {
    records: lcovRecords,
    mtimeMsByFile: coverageMtimeByFile,
    warnings: coverageWarnings,
    coverageAvailable,
  } = await loadCoverageRecords(
    rootDir,
    options.coveragePath ?? options.lcovPath,
    { allowEmpty: Boolean(options.docs || architectureGraph?.moduleByFile.size) },
  );
  const astResult = await analyzeTestAstEvidence(rootDir);
  const mutationPath = options.mutationReportPath ?? options.strykerPath;
  const mutationReport: ParsedMutationReport | undefined = mutationPath
    ? await loadMutationReport(rootDir, mutationPath)
    : undefined;
  const gitMeta = await readGitMeta(rootDir);
  const oracleBundle = await loadOracleBundle(rootDir, {
    expectationsPath: options.expectationsPath,
    defectsPath: options.defectsPath,
  });
  const externalOverlay = await loadExternalOverlay(rootDir, {
    sarifPath: options.sarifPath,
    knipPath: options.knipPath,
    libyearPath: options.libyearPath,
  });

  let totalLinesFound = 0;
  let totalLinesHit = 0;
  let totalBranchesFound = 0;
  let totalBranchesHit = 0;
  let totalCheckedLines = 0;
  let totalPseudoTestedMethods = 0;
  let totalContestedOracles = 0;

  const files: FileSummary[] = [];
  const findings: Finding[] = [];
  const unboostedFileRisk = new Map<FileSummary, number>();
  const unboostedFindingRisk = new Map<Finding, number>();

  for (const [relPath, record] of lcovRecords.entries()) {
    const absPath = path.join(rootDir, relPath);
    let sourceText = "";
    try {
      sourceText = await fs.readFile(absPath, "utf8");
    } catch {
      sourceText = "";
    }
    const sourceLines = sourceText ? sourceText.split(/\r?\n/) : [];
    const adapter = getLanguageAdapter(relPath);
    const spans = sourceText
      ? (adapter ?? tsLanguageAdapter).extractFunctionSpans(sourceText, relPath)
      : record.functions.map((f, idx, arr) => ({
          name: f.name,
          startLine: f.line,
          endLine: arr[idx + 1] ? arr[idx + 1]!.line - 1 : Math.max(f.line, ...record.lines.keys()),
          cyclomaticComplexity: 1,
        }));

    if (adapter?.filterProductionLines && spans.length > 0) {
      adapter.filterProductionLines(record.lines, spans);
      record.linesFound = record.lines.size;
      record.linesHit = Array.from(record.lines.values()).filter((v) => v > 0).length;
    }

    totalLinesFound += record.linesFound;
    totalLinesHit += record.linesHit;
    totalBranchesFound += record.branchesFound;
    totalBranchesHit += record.branchesHit;

    const effectiveSpans: ParsedFunctionSpan[] =
      spans.length > 0
        ? spans
        : [
            {
              name: path.basename(relPath, path.extname(relPath)),
              startLine: 1,
              endLine: Math.max(1, sourceLines.length, ...record.lines.keys()),
              cyclomaticComplexity: 1,
            },
          ];

    const fileLocByState = emptyLocByState();
    const lineStates: Record<number, EvidenceState> = {};
    const regions: FileSymbolRegion[] = [];

    const associatedTestFiles = new Map<string, string[]>();
    for (const span of effectiveSpans) {
      const ev = lookupFunctionAstEvidence(astResult, relPath, span.name);
      if (ev && ev.testFiles.length > 0) {
        associatedTestFiles.set(span.name, ev.testFiles);
      }
    }

    const gitFreshness = await analyzeFileGitFreshness({
      rootDir,
      relPath,
      currentSourceText: sourceText,
      functionSpans: effectiveSpans.map((s) => ({
        name: s.name,
        startLine: s.startLine,
        endLine: s.endLine,
      })),
      associatedTestFiles,
      reportGeneratedAtMs: coverageMtimeByFile.get(relPath),
    });
    const fileChurn90d = gitFreshness.churn90d;
    const sourceCommit = await lastCommitHash(rootDir, relPath);
    const fileExternalIssues = externalOverlay
      ? externalOverlay.issues.filter(
          (iss) => iss.file === relPath || iss.file.endsWith(`/${relPath}`),
        )
      : [];
    const unusedFile = Boolean(options.knipPath?.length) &&
      fileExternalIssues.some((issue) => issue.source === "knip" && issue.ruleId === "unused-file");

    for (const span of effectiveSpans) {
      const fnRecord = record.functions.find((f) => f.name === span.name);
      const lineDelta = fnRecord ? span.startLine - fnRecord.line : 0;
      const lcovStartLine = span.startLine - lineDelta;
      const lcovEndLine = span.endLine - lineDelta;

      const spanLines: Array<[number, number]> = [];
      for (const [ln, hits] of record.lines.entries()) {
        if (ln >= lcovStartLine && ln <= lcovEndLine) {
          spanLines.push([ln + lineDelta, hits]);
        }
      }

      if (spanLines.length === 0) continue;

      const spanBranches = record.branches.filter(
        (b) => b.line >= lcovStartLine && b.line <= lcovEndLine,
      );
      const spanBranchHit = spanBranches.filter((b) => b.taken > 0).length;
      const spanBranchPct = roundPct(spanBranchHit, spanBranches.length);
      const missingBranchEvidence = spanBranches.length === 0 && span.cyclomaticComplexity > 1;
      const hasIncompleteBranches = spanBranches.length > 0 && spanBranchHit < spanBranches.length;
      const branchEvidence: FileSymbolRegion["branchEvidence"] = missingBranchEvidence ? "missing"
        : spanBranches.length === 0 ? "not-applicable"
        : hasIncompleteBranches ? "partial" : record.format === "go" ? "approximate" : "covered";

      const uncoveredLines = spanLines
        .filter(([, h]) => h === 0)
        .map(([ln]) => ln)
        .sort((a, b) => a - b);
      const unhitBranchLines = Array.from(
        new Set(spanBranches.filter((b) => b.taken === 0).map((b) => b.line)),
      ).sort((a, b) => a - b);

      const hitsCount = spanLines.filter(([, h]) => h > 0).length;
      const lcovFnHits = fnRecord ? fnRecord.hits : hitsCount > 0 ? 1 : 0;

      const astEvidence = lookupFunctionAstEvidence(astResult, relPath, span.name);
      const executedByTests =
        hitsCount === 0
          ? 0
          : astEvidence
            ? Math.max(1, astEvidence.executedTestBlocks)
            : Math.max(1, lcovFnHits);

      const assertionsOnOutcome = hitsCount === 0 || !sourceText ? 0 : astEvidence?.assertionsOnOutcome ?? 0;

      const pseudoTested = hitsCount > 0 && assertionsOnOutcome === 0;
      if (pseudoTested) {
        totalPseudoTestedMethods++;
      }

      const fnFreshness = gitFreshness.functions.get(span.name);
      const fileMutationSummary = mutationReport?.byFile.get(relPath);
      const spanMutants = getSpanMutationSummary(
        fileMutationSummary,
        span.startLine,
        span.endLine,
      );
      const hasSurvivingMutants = spanMutants.survivingMutants.length > 0;
      const mutationEvidence: FileSymbolRegion["mutationEvidence"] = !mutationReport ? "not-run"
        : spanMutants.totalInSpan === 0 ? "missing" : hasSurvivingMutants ? "not-killed" : "killed";
      const missingRequiredMutation = options.requireMutation &&
        mutationEvidence !== "killed" && !hasSurvivingMutants;
      const oracle = await assessSymbolOracle({
        rootDir,
        file: relPath,
        symbol: span.name,
        testFiles: astEvidence?.testFiles ?? [],
        bundle: oracleBundle,
        sourceCommit,
      });
      if (oracle.contested) totalContestedOracles++;

      let regionState: EvidenceState;
      if (hitsCount === 0) {
        regionState = "fog";
      } else if (fnFreshness?.isFogReturned) {
        regionState = "fog-returned";
      } else if (pseudoTested || missingBranchEvidence || hasIncompleteBranches || hasSurvivingMutants || missingRequiredMutation) {
        regionState = "weak-evidence";
      } else if (oracle.contested) {
        regionState = "self-proof-fog";
      } else if (fnFreshness?.isSelfProofFog && !oracle.independentlyConfirmed) {
        regionState = "self-proof-fog";
      } else if (oracle.missedBoundary) {
        regionState = "weak-evidence";
      } else {
        regionState = "verified";
      }

      for (const [ln, hits] of spanLines) {
        if (lineStates[ln] !== undefined) continue;
        const lineState: EvidenceState = hits > 0 ? regionState : "fog";
        lineStates[ln] = lineState;
        fileLocByState[lineState]++;
        if (hits > 0 && assertionsOnOutcome > 0 && regionState !== "fog-returned") {
          totalCheckedLines++;
        }
      }

      const unverifiedInSpan =
        regionState === "verified" ? 0 : spanLines.length;
      const regionExternalIssues = externalOverlay
        ? matchRegionExternalIssues(
            fileExternalIssues,
            span.name,
            span.startLine,
            span.endLine,
          )
        : [];
      const structure = sourceText ? adapter?.analyzeFunctionStructure(sourceText, span, relPath) : undefined;
      const regionRiskInputs = {
        unverifiedLoc: regionState === "verified" ? 0 : Math.max(1, unverifiedInSpan),
        churn90d: fileChurn90d,
        cyclomaticComplexity: span.cyclomaticComplexity,
        state: regionState,
        externalIssuesCount: regionExternalIssues.length,
      };
      const regionRisk = computeRiskScore({ ...regionRiskInputs, ...structure });

      const findingId =
        regionState !== "verified"
          ? createDeterministicFindingId(relPath, span.name)
          : undefined;

      regions.push({
        symbol: span.name,
        startLine: span.startLine,
        endLine: span.endLine,
        loc: spanLines.length,
        state: regionState,
        riskScore: regionRisk,
        cyclomaticComplexity: span.cyclomaticComplexity,
        ...structure,
        executedByTests,
        assertionsOnOutcome,
        pseudoTested,
        branchCoveragePct: spanBranchPct,
        branchEvidence, mutationEvidence,
        ...(uncoveredLines.length > 0 ? { uncoveredLines } : {}),
        ...(unhitBranchLines.length > 0 ? { unhitBranchLines } : {}),
        lastCodeChangeAt: fnFreshness?.lastCodeChangeAt,
        lastTestChangeAt: fnFreshness?.lastTestChangeAt,
        survivingMutants: spanMutants.survivingMutants,
        ...(externalOverlay ? { externalIssues: regionExternalIssues } : {}),
        findingId,
      });

      if (regionState !== "verified" && findingId) {
        let reason: string;
        let suggestedAction: string;
        if (regionState === "fog-returned") {
          reason = `Executable logic in ${span.name} changed after its associated test evidence (Fog Returned).`;
          suggestedAction = `Update or add tests for the modified runtime logic in ${span.name} (${relPath}:${span.startLine}-${span.endLine}) and re-verify.`;
          if (oracle.contested) {
            reason += ` Outcome assertion also contradicts ${oracle.contestIds.join(", ")} (Oracle Contest).`;
            suggestedAction = `Do not rewrite the outcome assertion for ${span.name} to the current return value. Reconcile it with ${oracle.contestIds.join(", ")} before updating tests.`;
          }
        } else if (regionState === "fog") {
          const fogLineHint =
            uncoveredLines.length > 0 ? `; uncovered lines: ${formatLinePreview(uncoveredLines)}` : "";
          reason = `No test evidence executing ${span.name} (${spanLines.length} lines in fog${fogLineHint}).`;
          suggestedAction = `Add unit tests covering ${span.name} in ${relPath} (lines ${span.startLine}-${span.endLine}) with outcome assertions.`;
        } else if (oracle.contested) {
          reason = `Outcome assertion for ${span.name} contradicts ${oracle.contestIds.join(", ")} (Oracle Contest). Killing mutants cannot confirm a coupled assertion.`;
          suggestedAction = `Do not rewrite the outcome assertion for ${span.name} to the current return value. Reconcile the implementation or the assertion with ${oracle.contestIds.join(", ")}.`;
        } else if (regionState === "self-proof-fog") {
          reason = `${span.name} and its outcome assertion were authored in the same commit (Coupled Assertion). Mutation score cannot promote this Self-proof Fog to Verified.`;
          suggestedAction = `Confirm an Independent Expectation for ${span.name} in a separate commit. Do not rewrite the outcome assertion to match the current return value.`;
        } else if (pseudoTested) {
          reason = `${span.name} is executed by ${executedByTests} test(s) but has 0 outcome assertions (pseudo-tested method).`;
          suggestedAction = `Add explicit outcome assertions on the return value or side effects of ${span.name} in ${relPath} (lines ${span.startLine}-${span.endLine}).`;
        } else if (hasSurvivingMutants) {
          const firstMut = spanMutants.survivingMutants[0]!;
          reason = `${spanMutants.survivingMutants.length} mutant(s) survived in ${span.name} (e.g. line ${firstMut.line}: '${firstMut.original}' -> '${firstMut.mutated}').`;
          suggestedAction = `Add boundary and behavioral assertions in tests for ${span.name} (${relPath}:${span.startLine}-${span.endLine}) to kill surviving mutant(s).`;
        } else if (oracle.missedBoundary) {
          const expected = oracle.confirmedExpectedLiteral ?? "the confirmed outcome";
          reason = `Historical defect ${oracle.missedIds.join(", ")} input is not asserted for ${span.name} (missed boundary).`;
          suggestedAction = `Add an outcome assertion for ${span.name} covering ${oracle.missedIds.join(", ")} and expecting ${expected}. Do not copy the current return value.`;
        } else if (missingBranchEvidence) {
          reason = `${span.name} contains branches but the coverage report has no branch records for this region.`;
          suggestedAction = "Regenerate coverage with branch instrumentation enabled.";
        } else if (missingRequiredMutation) {
          reason = `${span.name} has no valid mutation evidence (strict mutation mode).`;
          suggestedAction = "Generate a mutation report for this region and pass --mutation-report.";
        } else {
          const branchLineHint =
            unhitBranchLines.length > 0
              ? `; unhit branch lines: ${formatLinePreview(unhitBranchLines)}`
              : "";
          reason = `${span.name} has incomplete branch coverage (${spanBranchPct}% branches taken${branchLineHint}).`;
          suggestedAction = `Add branch tests for ${span.name} in ${relPath} (lines ${span.startLine}-${span.endLine}) to cover all conditional paths with outcome assertions.`;
        }

        const deadCodeFog =
          Boolean(options.knipPath?.length) &&
          (regionState === "fog" || regionState === "weak-evidence") &&
          (unusedFile || regionExternalIssues.some((issue) =>
            issue.source === "knip" && issue.ruleId === "unused-export"));
        const deadCodeSubject = unusedFile ? relPath : `${span.name} in ${relPath}`;
        if (deadCodeFog) {
          suggestedAction = `Check references to ${deadCodeSubject} and remove the dead code if unused before adding tests.`;
        }

        const finding: Finding = {
          id: findingId,
          title: span.name,
          state: regionState,
          ...(deadCodeFog ? { tags: ["dead-code-fog"] } : {}),
          riskScore: regionRisk,
          agentReady: !oracle.contested && regionState !== "self-proof-fog",
          location: {
            file: relPath,
            symbol: span.name,
            startLine: span.startLine,
            endLine: span.endLine,
          },
          reason,
          evidence: {
            executedByTests,
            assertionsOnOutcome,
            pseudoTested,
            oracleContest: oracle.contested,
            oracleIds: oracle.contested ? oracle.contestIds : oracle.missedIds,
            missedBoundary: oracle.missedBoundary,
            ...(fnFreshness?.lastCodeChangeAt ? { lastCodeChangeAt: fnFreshness.lastCodeChangeAt } : {}),
            ...(fnFreshness?.lastTestChangeAt ? { lastTestChangeAt: fnFreshness.lastTestChangeAt } : {}),
            survivingMutants: spanMutants.survivingMutants,
            ...structure,
            ...(uncoveredLines.length > 0 ? { uncoveredLines } : {}),
            ...(unhitBranchLines.length > 0 ? { unhitBranchLines } : {}),
            ...(externalOverlay ? { externalIssues: regionExternalIssues } : {}),
          },
          ...(externalOverlay ? { externalIssues: regionExternalIssues } : {}),
          suggestedAction,
          acceptanceCheck: deadCodeFog ? {
            command: `${CODEFOG_COMMAND} --json`,
            criteria: [`Confirm ${deadCodeSubject} is unused, remove it, and regenerate the Knip report.`],
          } : {
            command: `${CODEFOG_COMMAND} verify ${relPath} --mutants --oracle --lines ${span.startLine}-${span.endLine}`,
            criteria: [
              `Lines ${span.startLine}-${span.endLine} in ${relPath} reach verified state`,
              `All mutants in ${span.name} are killed`,
              ...(oracle.contested || regionState === "self-proof-fog"
                ? [
                    `The outcome assertion literal for ${span.name} is not rewritten to the current return value`,
                  ]
                : []),
            ],
          },
        };
        findings.push(finding);
        if (structure && hasStructuralRisk(structure)) {
          const risk = computeRiskScore(regionRiskInputs);
          if (risk !== regionRisk) unboostedFindingRisk.set(finding, risk);
        }
      }
    }

    // A hit outside an analyzed function is execution evidence only, not proof.
    for (const [ln, hits] of record.lines.entries()) {
      if (lineStates[ln] !== undefined) continue;
      const st: EvidenceState = hits > 0 ? "weak-evidence" : "fog";
      lineStates[ln] = st;
      fileLocByState[st]++;
    }

    const totalFileLoc =
      fileLocByState["fog-returned"] +
      fileLocByState.fog +
      fileLocByState["self-proof-fog"] +
      fileLocByState["weak-evidence"] +
      fileLocByState.verified;
    const unverifiedLoc = totalFileLoc - fileLocByState.verified;
    const dominantState = getDominantState(fileLocByState);
    const totalComplexity = regions.reduce((acc, r) => acc + r.cyclomaticComplexity, 0) || 1;
    const unverifiedRegions = regions.filter((r) => r.state !== "verified");
    const fileRiskInputs = {
      unverifiedLoc,
      churn90d: fileChurn90d,
      cyclomaticComplexity: totalComplexity,
      state: dominantState,
      externalIssuesCount: fileExternalIssues.length,
    };
    const fileStructure = {
      cognitiveComplexity: unverifiedRegions.reduce((max, region) => Math.max(max, region.cognitiveComplexity ?? 0), 0),
      errorMaskingLines: unverifiedRegions.flatMap((region) => region.errorMaskingLines ?? []),
    };
    const fileRisk = computeRiskScore({ ...fileRiskInputs, ...fileStructure });

    const file: FileSummary = {
      path: relPath,
      modulePath: deriveModulePath(relPath),
      totalLoc: totalFileLoc,
      unverifiedLoc,
      dominantState,
      trustScore: computeTrustScore(fileLocByState),
      riskScore: fileRisk,
      churn90d: fileChurn90d,
      ...(gitFreshness.shortTermChurn14d !== undefined ? { shortTermChurn14d: gitFreshness.shortTermChurn14d } : {}),
      cyclomaticComplexity: totalComplexity,
      locByState: fileLocByState,
      lines: sourceLines,
      lineStates,
      regions,
      ...(externalOverlay ? { externalIssues: fileExternalIssues } : {}),
    };
    files.push(file);
    if (hasStructuralRisk(fileStructure)) {
      const risk = computeRiskScore(fileRiskInputs);
      if (risk !== fileRisk) unboostedFileRisk.set(file, risk);
    }
  }

  // Group into modules
  const moduleMap = new Map<string, FileSummary[]>();
  for (const file of files) {
    const list = moduleMap.get(file.modulePath) ?? [];
    list.push(file);
    moduleMap.set(file.modulePath, list);
  }

  const modules: ModuleSummary[] = [];
  const unboostedModuleRisk = new Map<ModuleSummary, number>();
  for (const [modPath, modFiles] of moduleMap.entries()) {
    const modLoc = emptyLocByState();
    let verifiedFilesCollapsed = 0;
    let maxRiskScore = 0;

    for (const f of modFiles) {
      for (const k of Object.keys(modLoc) as EvidenceState[]) {
        modLoc[k] += f.locByState[k];
      }
      if (f.dominantState === "verified") {
        verifiedFilesCollapsed++;
      }
      if (f.riskScore > maxRiskScore) {
        maxRiskScore = f.riskScore;
      }
    }

    const module: ModuleSummary = {
      path: modPath,
      totalFiles: modFiles.length,
      verifiedFilesCollapsed,
      trustScore: computeTrustScore(modLoc),
      maxRiskScore,
      locByState: modLoc,
    };
    modules.push(module);
    if (unboostedFileRisk.size > 0) {
      const risk = modFiles.reduce((max, file) => Math.max(max, unboostedFileRisk.get(file) ?? file.riskScore), 0);
      if (risk !== maxRiskScore) unboostedModuleRisk.set(module, risk);
    }
  }

  const repoLocByState = emptyLocByState();
  for (const m of modules) {
    for (const k of Object.keys(repoLocByState) as EvidenceState[]) {
      repoLocByState[k] += m.locByState[k];
    }
  }

  const totalLoc =
    repoLocByState["fog-returned"] +
    repoLocByState.fog +
    repoLocByState["self-proof-fog"] +
    repoLocByState["weak-evidence"] +
    repoLocByState.verified;

  const docResult = options.docs
    ? await analyzeDocClaims({
        rootDir,
        checkExternalLinks: options.checkExternalLinks,
        runDocs: options.runDocs,
      })
    : undefined;

  let docFiles: DocFileSummary[] | undefined;
  if (docResult) {
    for (const f of findings) {
      f.subjectType = "code";
      f.tags ??= [];
    }
    findings.push(...docResult.docFindings);

    const claimsByFile = new Map<string, DocClaim[]>();
    for (const c of docResult.docClaims) {
      const list = claimsByFile.get(c.file) ?? [];
      list.push(c);
      claimsByFile.set(c.file, list);
    }

    docFiles = [];
    for (const parsedDoc of docResult.parsedDocs) {
      if (parsedDoc.ignoredFile) continue;
      const fileClaims = claimsByFile.get(parsedDoc.file) ?? [];
      if (fileClaims.length === 0) continue;

      const claimsByState = emptyLocByState();
      const docLineStates: Record<number, EvidenceState> = {};
      for (const claim of fileClaims) {
        claimsByState[claim.state]++;
        for (let ln = claim.startLine; ln <= claim.endLine; ln++) {
          const prev = docLineStates[ln];
          if (
            prev === undefined ||
            STATE_EVIDENCE_RANK[claim.state] < STATE_EVIDENCE_RANK[prev]
          ) {
            docLineStates[ln] = claim.state;
          }
        }
      }

      const totalClaims = fileClaims.length;
      const unverifiedClaims = totalClaims - claimsByState.verified;
      const dominantState = getDominantState(claimsByState);
      const docFileRisk = computeRiskScore({
        unverifiedLoc: unverifiedClaims,
        churn90d: 1,
        cyclomaticComplexity: 1,
        state: dominantState,
      });

      docFiles.push({
        path: parsedDoc.file,
        modulePath: "docs",
        totalClaims,
        unverifiedClaims,
        dominantState,
        trustScore: computeTrustScore(claimsByState),
        riskScore: docFileRisk,
        claimsByState,
        lines: parsedDoc.lines,
        lineStates: docLineStates,
        claims: fileClaims,
      });
    }

    docFiles.sort(
      (a, b) =>
        b.riskScore - a.riskScore ||
        b.totalClaims - a.totalClaims ||
        a.path.localeCompare(b.path),
    );

    const docMaxRisk = docFiles.reduce((max, df) => Math.max(max, df.riskScore), 0);
    modules.push({
      path: "docs",
      totalFiles: docFiles.length,
      verifiedFilesCollapsed: docFiles.filter((df) => df.dominantState === "verified").length,
      trustScore: docResult.docTrustScore,
      maxRiskScore: docMaxRisk,
      locByState: { ...docResult.docClaimsByState },
    });
  }

  const architecture = architectureGraph
    ? await analyzeArchitecture(rootDir, files, architectureGraph)
    : undefined;
  if (architecture) findings.push(...architecture.findings);

  const byModuleRisk = (a: ModuleSummary, b: ModuleSummary) => b.maxRiskScore - a.maxRiskScore || a.trustScore - b.trustScore;
  const byFindingRisk = (a: Finding, b: Finding) => b.riskScore - a.riskScore || a.id.localeCompare(b.id);
  // Preserve the legacy risk ordering and values in the non-TTY summary.
  const terminalEvidence = unboostedModuleRisk.size > 0 || unboostedFindingRisk.size > 0
    ? {
        modules: modules.map((module) => ({
          ...module, maxRiskScore: unboostedModuleRisk.get(module) ?? module.maxRiskScore,
        })).sort(byModuleRisk),
        findings: findings.map((finding) => ({
          ...finding, riskScore: unboostedFindingRisk.get(finding) ?? finding.riskScore,
        })).sort(byFindingRisk),
      }
    : undefined;
  modules.sort(byModuleRisk);
  findings.sort(byFindingRisk);
  files.sort((a, b) => b.riskScore - a.riskScore || a.path.localeCompare(b.path));

  const report: CodefogReport = {
    $schema: "https://codefog.dev/schemas/v1/report.json",
    version: "1.0.0",
    repository: {
      name: path.basename(rootDir),
      branch: gitMeta.branch,
      commit: gitMeta.commit,
      generatedAt: new Date().toISOString(),
      ...(options.diffBase ? { baseRef: options.diffBase } : {}),
    },
    summary: {
      trustScore: computeTrustScore(repoLocByState),
      ...(docResult
        ? {
            docTrustScore: docResult.docTrustScore,
            totalDocClaims: docResult.totalDocClaims,
            docClaimsByState: docResult.docClaimsByState,
          }
        : {}),
      totalFiles: files.length,
      totalLoc,
      metrics: {
        lineCoveragePct: roundPct(totalLinesHit, totalLinesFound),
        branchCoveragePct: roundPct(totalBranchesHit, totalBranchesFound),
        checkedCoveragePct: roundPct(totalCheckedLines, totalLinesFound),
        mutationScorePct: mutationReport?.mutationScorePct ?? 0,
        pseudoTestedMethods: totalPseudoTestedMethods,
        contestedOracles: totalContestedOracles,
        coverageAvailable,
        mutationAvailable: mutationReport !== undefined,
      },
      locByState: repoLocByState,
    },
    ...(docResult
      ? {
          docTrustScore: docResult.docTrustScore,
          docClaims: docResult.docClaims,
          docFiles,
        }
      : {}),
    modules,
    findings,
    files,
    warnings: architecture?.warning ? [...coverageWarnings, architecture.warning] : coverageWarnings,
    ...(architecture ? { architecture: architecture.summary } : {}),
    ...(externalOverlay ? { external: externalOverlay } : {}),
    ...(externalOverlay?.libyear ? { libyear: externalOverlay.libyear } : {}),
  };

  if (terminalEvidence) plainTerminalEvidence.set(report, terminalEvidence);
  return report;
}
