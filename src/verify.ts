import * as fs from "node:fs/promises";
import * as path from "node:path";
import { exec, execFile } from "node:child_process";
import * as os from "node:os";
import { promisify } from "node:util";
import { loadArchitectureContract } from "./architecture-contract.js";
import { analyzeArchitectureGraph } from "./architecture.js";
import { analyzeTestAstEvidence, lookupFunctionAstEvidence } from "./ast-evidence.js";
import {
  analyzeDocClaims,
  buildRepoSymbolIndex,
  extractSymbolsFromSource,
  isInstructionFile,
  loadPackageManifestInfo,
  type DocBlock,
  type ParsedDocFile,
  type RepoSymbolIndex,
} from "./doc-claims.js";
import { createGitTimelineSession, type GitTimelineSession } from "./git-freshness.js";
import { getLanguageAdapter, tsLanguageAdapter } from "./adapters/index.js";
import { isCompilerErrorOutput, type PolyglotCandidateMutation } from "./adapters/shared.js";
import { assessSymbolOracle, lastCommitHash, loadOracleBundle } from "./oracle.js";
import type { DeletedDocClaimEvent, DocClaim, DocReferent, SurvivingMutant } from "./types.js";

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

export interface VerifyOptions {
  rootDir: string;
  targetFile: string;
  mutants: boolean;
  startLine?: number;
  endLine?: number;
  testCmd?: string;
  allowSourceChange?: boolean;
  oracle?: boolean;
  expectationsPath?: string;
  defectsPath?: string;
  runDocs?: boolean;
  arch?: boolean;
  archConfigPath?: string;
}

export interface VerifyResult {
  passed: boolean;
  exitCode: number;
  summary: string;
  totalMutants: number;
  killedMutants: number;
  survivingMutants: SurvivingMutant[];
  violations: string[];
  invalidMutants?: number;
  inconclusiveMutants?: number;
}

function countControlFlowBranches(sourceText: string, fileName: string): number {
  const adapter = getLanguageAdapter(fileName) ?? tsLanguageAdapter;
  return adapter.countControlFlowBranches(sourceText, fileName);
}

function extractFunctionNamesInRange(
  sourceText: string,
  fileName: string,
  startLine?: number,
  endLine?: number,
): string[] {
  const adapter = getLanguageAdapter(fileName) ?? tsLanguageAdapter;
  return adapter.extractFunctionSpans(sourceText, fileName)
    .filter((span) =>
      startLine === undefined ||
      endLine === undefined ||
      (span.endLine >= startLine && span.startLine <= endLine),
    )
    .map((span) => span.name);
}

export function generateCandidateMutations(
  sourceText: string,
  fileName: string,
  startLine?: number,
  endLine?: number,
): PolyglotCandidateMutation[] {
  const adapter = getLanguageAdapter(fileName) ?? tsLanguageAdapter;
  return adapter.generateCandidateMutations(sourceText, startLine, endLine, fileName);
}

type TestOutcome = "passed" | "failed" | "invalid" | "inconclusive";

async function runCommandOutcome(cmd: string, cwd: string): Promise<TestOutcome> {
  try {
    await execAsync(cmd, { cwd, timeout: 30_000 });
    return "passed";
  } catch (err: any) {
    const combinedOutput = `${err?.stdout ?? ""}\n${err?.stderr ?? ""}\n${err?.message ?? ""}`;
    // exec can report a signal directly, or the shell may return 128+signal.
    // Buffer overflow, timeouts, unavailable commands, and abnormal exits are
    // not proof of a behavioral test failure.
    if (err?.killed || err?.signal || typeof err?.code !== "number" || err.code >= 126) {
      return "inconclusive";
    }
    if (isCompilerErrorOutput(combinedOutput)) return "invalid";
    if (err.code !== 1 || /no tests (?:found|were run)|command not found|cannot find module|ENOENT/i.test(combinedOutput)) {
      return "inconclusive";
    }
    return "failed";
  }
}

async function createVerificationWorkspace(rootDir: string): Promise<string> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "codefog-verify-"));
  try {
    // Never carry a linked Git worktree's .git file into a disposable copy.
    // Project-local dependencies and uncommitted files remain available.
    if (path.relative(rootDir, tmp).split(path.sep)[0] !== ".." &&
        !path.isAbsolute(path.relative(rootDir, tmp))) {
      throw new Error("Verification workspace must be outside the target repository");
    }
    await fs.cp(rootDir, tmp, {
      recursive: true, verbatimSymlinks: true,
      filter: (file) => path.basename(file) !== ".git",
    });
    return tmp;
  } catch (error) {
    await fs.rm(tmp, { recursive: true, force: true });
    throw error;
  }
}

async function checkAntiGamingSourceIntegrity(
  rootDir: string,
  relTarget: string,
  currentSource: string,
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", ["show", `HEAD:${relTarget}`], { cwd: rootDir });
    if (!stdout) return null;
    const headBranches = countControlFlowBranches(stdout, relTarget);
    const currentBranches = countControlFlowBranches(currentSource, relTarget);
    if (currentBranches < headBranches) {
      return `Anti-gaming gate triggered: business source file ${relTarget} was modified and lost control-flow branches (${headBranches} -> ${currentBranches} branches compared to HEAD). Pass --allow-source-change if this refactoring is intentional.`;
    }
  } catch {
    // Not in git or file not in HEAD yet
  }
  return null;
}

async function detectDefaultTestCommand(
  rootDir: string,
  associatedTestFiles: string[],
  targetFile: string,
): Promise<string> {
  const adapter = getLanguageAdapter(targetFile) ?? tsLanguageAdapter;
  return adapter.defaultTestCommand(rootDir, associatedTestFiles);
}

export function isDocVerifyTarget(filePath: string): boolean {
  const norm = filePath.replace(/\\/g, "/");
  return /\.(?:md|mdc|markdown)$/i.test(norm) || isInstructionFile(norm);
}

interface AlignedBlockHunk {
  headBlocks: DocBlock[];
  curBlocks: DocBlock[];
}

export function alignDocBlockHunks(
  headDoc: ParsedDocFile,
  curDoc: ParsedDocFile,
): AlignedBlockHunk[] {
  const H = headDoc.blocks.filter((b) => !b.ignored);
  const C = curDoc.blocks.filter((b) => !b.ignored);
  const m = H.length;
  const n = C.length;

  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (H[i]!.kind === C[j]!.kind && H[i]!.normalizedText === C[j]!.normalizedText) {
        dp[i]![j] = 1 + dp[i + 1]![j + 1]!;
      } else {
        dp[i]![j] = Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
      }
    }
  }

  const anchors: Array<{ hi: number; ci: number }> = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (H[i]!.kind === C[j]!.kind && H[i]!.normalizedText === C[j]!.normalizedText) {
      anchors.push({ hi: i, ci: j });
      i++;
      j++;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      i++;
    } else {
      j++;
    }
  }

  const hunks: AlignedBlockHunk[] = [];
  let prevH = 0;
  let prevC = 0;
  for (const anchor of anchors) {
    if (anchor.hi > prevH || anchor.ci > prevC) {
      hunks.push({
        headBlocks: H.slice(prevH, anchor.hi),
        curBlocks: C.slice(prevC, anchor.ci),
      });
    }
    prevH = anchor.hi + 1;
    prevC = anchor.ci + 1;
  }
  if (prevH < m || prevC < n) {
    hunks.push({
      headBlocks: H.slice(prevH, m),
      curBlocks: C.slice(prevC, n),
    });
  }

  return hunks;
}

async function findHistoricalSiblingSymbols(
  gitSession: GitTimelineSession,
  file: string,
  referentSymbol: string,
): Promise<Set<string>> {
  if (!gitSession.isGitRepo) return new Set();
  const commits = await gitSession.getFileCommits(file);
  for (const c of commits) {
    const text = await gitSession.getFileTextAtCommit(c.sha, file);
    if (!text) continue;
    const syms = extractSymbolsFromSource(text, file);
    if (syms.some((s) => s.name === referentSymbol)) {
      return new Set(syms.filter((s) => s.name !== referentSymbol).map((s) => s.name));
    }
  }
  return new Set();
}

function normalizeFingerprintForRename(fp: string, symbolName: string): string {
  let normalized = fp;
  if (normalized.startsWith(`${symbolName}:`)) {
    normalized = normalized.slice(symbolName.length + 1);
  }
  const escaped = symbolName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return normalized.replace(new RegExp(`\\b${escaped}\\b`, "g"), "__SELF__");
}

async function resolveExistingReferentsForClaim(
  claim: DocClaim,
  symbolIndex: RepoSymbolIndex,
  gitSession: GitTimelineSession,
  rootDir: string,
  pkgInfo: Awaited<ReturnType<typeof loadPackageManifestInfo>>,
  curDoc?: ParsedDocFile,
): Promise<DocReferent[]> {
  const refs =
    claim.referents.length > 0
      ? claim.referents
      : claim.referent
        ? [claim.referent]
        : [];
  const active: DocReferent[] = [];

  for (const ref of refs) {
    if (ref.kind === "symbol") {
      const symName = ref.symbol ?? claim.text;
      const byName =
        symbolIndex.byQualifiedName.get(symName) ??
        symbolIndex.byName.get(symName) ??
        [];
      const inSameFile = ref.file ? byName.filter((s) => s.file === ref.file) : [];
      const matched = inSameFile.length > 0 ? inSameFile : byName;
      if (matched.length > 0) {
        for (const s of matched) {
          active.push({
            kind: "symbol",
            file: s.file,
            symbol: s.name,
            startLine: s.startLine,
            endLine: s.endLine,
            runtimeFingerprint: s.runtimeFingerprint,
          });
        }
        continue;
      }

      // Check if symbol was renamed in ref.file (using runtimeFingerprint identity, never line overlap alone)
      if (ref.file && ref.runtimeFingerprint) {
        const curFileSyms = symbolIndex.byFile.get(ref.file) ?? [];
        const histSiblings = await findHistoricalSiblingSymbols(gitSession, ref.file, symName);
        const newSymsInFile = curFileSyms.filter((s) => !histSiblings.has(s.name));
        const targetNormFp = normalizeFingerprintForRename(ref.runtimeFingerprint, symName);

        const fpMatches = newSymsInFile.filter(
          (s) =>
            normalizeFingerprintForRename(s.runtimeFingerprint, s.name) === targetNormFp,
        );
        if (fpMatches.length > 0) {
          for (const s of fpMatches) {
            active.push({
              kind: "symbol",
              file: s.file,
              symbol: s.name,
              startLine: s.startLine,
              endLine: s.endLine,
              runtimeFingerprint: s.runtimeFingerprint,
            });
          }
          continue;
        }
      }
    } else if (ref.kind === "script" && ref.script) {
      if (pkgInfo.scripts.has(ref.script)) {
        active.push({
          kind: "script",
          file: "package.json",
          script: ref.script,
          scriptDefinition: pkgInfo.scripts.get(ref.script),
        });
      }
    } else if (ref.kind === "file" && ref.file) {
      try {
        await fs.access(path.join(rootDir, ref.file));
        active.push({ kind: "file", file: ref.file });
      } catch {
        // file deleted
      }
    } else if (ref.kind === "bin" && ref.bin) {
      const binOk =
        pkgInfo.binNames.has(ref.bin) &&
        (!ref.subcommand || pkgInfo.binSubcommands.has(ref.subcommand));
      if (binOk) {
        active.push(ref);
      }
    } else if (ref.kind === "anchor" && ref.anchor) {
      if (curDoc?.headings.some((h) => h.slug === ref.anchor)) {
        active.push(ref);
      }
    }
  }

  return active;
}

function claimMatchesAnyReferent(claim: DocClaim, referents: DocReferent[]): boolean {
  const claimRefs =
    claim.referents.length > 0
      ? claim.referents
      : claim.referent
        ? [claim.referent]
        : [];
  for (const cr of claimRefs) {
    for (const tr of referents) {
      if (cr.kind !== tr.kind) continue;
      if (cr.kind === "symbol" && cr.file === tr.file && cr.symbol === tr.symbol) {
        return true;
      }
      if (cr.kind === "file" && cr.file === tr.file) {
        return true;
      }
      if (cr.kind === "script" && cr.script === tr.script) {
        return true;
      }
      if (cr.kind === "bin" && cr.bin === tr.bin && cr.subcommand === tr.subcommand) {
        return true;
      }
      if (cr.kind === "anchor" && cr.anchor === tr.anchor) {
        return true;
      }
    }
  }
  return false;
}

interface AlignedClaimPairResult {
  deletedClaims: Array<{ headClaim: DocClaim; activeReferents: DocReferent[] }>;
  retainedDeadSymbolClaims: DocClaim[];
  modifiedCurBlocks: DocBlock[];
}

async function analyzeAlignedDocBlockClaims(params: {
  headDoc: ParsedDocFile;
  curDoc: ParsedDocFile;
  headFileClaims: DocClaim[];
  curFileClaims: DocClaim[];
  curSymbolIndex: RepoSymbolIndex;
  gitSession: GitTimelineSession;
  rootDir: string;
  pkgInfo: Awaited<ReturnType<typeof loadPackageManifestInfo>>;
  inRange?: (start: number, end: number) => boolean;
}): Promise<AlignedClaimPairResult> {
  const {
    headDoc,
    curDoc,
    headFileClaims,
    curFileClaims,
    curSymbolIndex,
    gitSession,
    rootDir,
    pkgInfo,
    inRange = () => true,
  } = params;

  const hunks = alignDocBlockHunks(headDoc, curDoc);
  const deletedClaims: Array<{ headClaim: DocClaim; activeReferents: DocReferent[] }> = [];
  const retainedDeadSymbolClaims: DocClaim[] = [];
  const modifiedCurBlocks: DocBlock[] = [];

  for (const hunk of hunks) {
    const hunkInRange =
      hunk.headBlocks.some((b) => inRange(b.startLine, b.endLine)) ||
      hunk.curBlocks.some((b) => inRange(b.startLine, b.endLine));
    if (!hunkInRange) continue;

    for (const cb of hunk.curBlocks) {
      if (inRange(cb.startLine, cb.endLine)) {
        modifiedCurBlocks.push(cb);
      }
    }

    const pairCount =
      hunk.headBlocks.length === hunk.curBlocks.length ? hunk.headBlocks.length : 0;

    for (let idx = 0; idx < hunk.headBlocks.length; idx++) {
      const hb = hunk.headBlocks[idx]!;
      const pairedCurBlocks =
        pairCount > 0 ? [hunk.curBlocks[idx]!] : hunk.curBlocks;
      if (
        !inRange(hb.startLine, hb.endLine) &&
        !pairedCurBlocks.some((cb) => inRange(cb.startLine, cb.endLine))
      ) {
        continue;
      }

      const hbClaims = headFileClaims.filter(
        (c) => c.blockStartLine === hb.startLine && c.blockEndLine === hb.endLine,
      );
      const cbClaims = curFileClaims.filter((c) =>
        pairedCurBlocks.some(
          (cb) => c.blockStartLine === cb.startLine && c.blockEndLine === cb.endLine,
        ),
      );

      for (const hc of hbClaims) {
        if (hc.state !== "fog-returned") continue;
        const activeRefs = await resolveExistingReferentsForClaim(
          hc,
          curSymbolIndex,
          gitSession,
          rootDir,
          pkgInfo,
          curDoc,
        );
        if (activeRefs.length === 0) {
          if (hc.kind === "symbol") {
            const retainedDeadClaim = cbClaims.find(
              (cc) =>
                cc.kind === "symbol" &&
                (cc.text === hc.text || cc.rawText === hc.rawText),
            );
            if (retainedDeadClaim) {
              retainedDeadSymbolClaims.push(retainedDeadClaim);
            }
          }
          continue;
        }

        const kept = cbClaims.some(
          (cc) => cc.state !== "fog-returned" && claimMatchesAnyReferent(cc, activeRefs),
        );
        if (!kept) {
          deletedClaims.push({ headClaim: hc, activeReferents: activeRefs });
        }
      }
    }
  }

  return { deletedClaims, retainedDeadSymbolClaims, modifiedCurBlocks };
}

export async function verifyDocTarget(options: VerifyOptions): Promise<VerifyResult> {
  const rootDir = path.resolve(options.rootDir);
  const absTarget = path.resolve(rootDir, options.targetFile);
  const relTarget = path.relative(rootDir, absTarget).replace(/\\/g, "/");

  const [gitSession, curSymbolIndex, pkgInfo] = await Promise.all([
    createGitTimelineSession(rootDir),
    buildRepoSymbolIndex(rootDir),
    loadPackageManifestInfo(rootDir),
  ]);

  const headText = gitSession.isGitRepo
    ? await gitSession.getFileTextAtCommit("HEAD", relTarget)
    : null;

  const [headAnalysis, curAnalysis] = await Promise.all([
    headText !== null
      ? analyzeDocClaims({
          rootDir,
          docFileOverrides: new Map([[relTarget, headText]]),
          extraDocFiles: [relTarget],
        })
      : Promise.resolve(null),
    analyzeDocClaims({
      rootDir,
      runDocs: options.runDocs,
      extraDocFiles: [relTarget],
    }),
  ]);

  const curDoc = curAnalysis.parsedDocs.find((d) => d.file === relTarget);
  const headDoc = headAnalysis?.parsedDocs.find((d) => d.file === relTarget);
  const curFileClaims = curAnalysis.docClaims.filter((c) => c.file === relTarget);
  const headFileClaims = (headAnalysis?.docClaims ?? []).filter((c) => c.file === relTarget);

  const violations: string[] = [];

  const inRange = (start: number, end: number): boolean => {
    if (options.startLine !== undefined && end < options.startLine) return false;
    if (options.endLine !== undefined && start > options.endLine) return false;
    return true;
  };

  if (!options.allowSourceChange && gitSession.isGitRepo) {
    const referentFiles = new Set<string>();
    for (const c of [...headFileClaims, ...curFileClaims]) {
      if (!inRange(c.blockStartLine, c.blockEndLine) && !inRange(c.startLine, c.endLine)) {
        continue;
      }
      const refs =
        c.referents.length > 0 ? c.referents : c.referent ? [c.referent] : [];
      for (const r of refs) {
        if (
          r.file &&
          r.file !== relTarget &&
          r.kind !== "generated-artifact" &&
          !isDocVerifyTarget(r.file)
        ) {
          referentFiles.add(r.file);
        }
      }
    }

    for (const refFile of Array.from(referentFiles).sort()) {
      const headRefText = await gitSession.getFileTextAtCommit("HEAD", refFile);
      let curRefText: string | null = null;
      try {
        curRefText = (await fs.readFile(path.join(rootDir, refFile), "utf8")).trim();
      } catch {
        curRefText = null;
      }
      if (headRefText === null ? curRefText !== null : curRefText !== headRefText.trim()) {
        violations.push(
          `Anti-gaming gate triggered: referent source file '${refFile}' has uncommitted changes relative to HEAD while verifying ${relTarget}. Pass --allow-source-change if modifying source code is intentional.`,
        );
      }
    }
  }

  if (headDoc && curDoc) {
    const checkedClaimIds = new Set<string>();
    const aligned = await analyzeAlignedDocBlockClaims({
      headDoc,
      curDoc,
      headFileClaims,
      curFileClaims,
      curSymbolIndex,
      gitSession,
      rootDir,
      pkgInfo,
      inRange,
    });

    for (const { headClaim, activeReferents } of aligned.deletedClaims) {
      const refDesc = activeReferents
        .map((r) => (r.file && r.symbol ? `${r.file} (${r.symbol})` : r.file ?? r.symbol ?? headClaim.text))
        .join(", ");
      violations.push(
        `Anti-gaming gate triggered: fog-returned doc claim '${headClaim.text}' at ${relTarget}:${headClaim.startLine} was deleted or rewritten into vague text while referent ${refDesc} still exists.`,
      );
    }

    for (const retainedDeadClaim of aligned.retainedDeadSymbolClaims) {
      if (!checkedClaimIds.has(retainedDeadClaim.id)) {
        checkedClaimIds.add(retainedDeadClaim.id);
        violations.push(
          `Unresolvable doc claim '${retainedDeadClaim.text}' (${retainedDeadClaim.kind}) in modified block at ${relTarget}:${retainedDeadClaim.startLine}.`,
        );
      }
    }

    // Rule 3: All claims in modified blocks must be resolvable (and code blocks must pass under --run-docs)
    for (const cb of aligned.modifiedCurBlocks) {
      const cbClaims = curFileClaims.filter(
        (c) => c.blockStartLine === cb.startLine && c.blockEndLine === cb.endLine,
      );
      for (const cc of cbClaims) {
        if (cc.state === "fog-returned" && !checkedClaimIds.has(cc.id)) {
          checkedClaimIds.add(cc.id);
          if (cc.kind === "code-block" && cc.executionOutput) {
            violations.push(
              `Doc code block at ${relTarget}:${cc.startLine}-${cc.endLine} failed execution: ${cc.executionOutput}`,
            );
          } else {
            violations.push(
              `Unresolvable doc claim '${cc.text}' (${cc.kind}) in modified block at ${relTarget}:${cc.startLine}.`,
            );
          }
        }
      }
    }

    if (options.runDocs) {
      for (const cc of curFileClaims) {
        if (
          cc.kind === "code-block" &&
          cc.state === "fog-returned" &&
          inRange(cc.blockStartLine, cc.blockEndLine) &&
          !checkedClaimIds.has(cc.id)
        ) {
          checkedClaimIds.add(cc.id);
          violations.push(
            `Doc code block at ${relTarget}:${cc.startLine}-${cc.endLine} failed execution: ${cc.executionOutput ?? "execution failed"}`,
          );
        }
      }
    }

    for (const cc of curFileClaims) {
      if (
        cc.state === "fog-returned" &&
        inRange(cc.blockStartLine, cc.blockEndLine) &&
        !checkedClaimIds.has(cc.id)
      ) {
        checkedClaimIds.add(cc.id);
        violations.push(
          `Unresolved or fog-returned doc claim '${cc.text}' (${cc.kind}) at ${relTarget}:${cc.startLine}.`,
        );
      }
    }
  } else {
    for (const cc of curFileClaims) {
      if (cc.state === "fog-returned" && inRange(cc.blockStartLine, cc.blockEndLine)) {
        violations.push(
          `Unresolvable doc claim '${cc.text}' (${cc.kind}) at ${relTarget}:${cc.startLine}.`,
        );
      }
    }
  }

  if (violations.length > 0) {
    return {
      passed: false,
      exitCode: 1,
      summary:
        `Verification FAILED for ${relTarget}:\n` +
        violations.map((v) => `  - ${v}`).join("\n"),
      totalMutants: 0,
      killedMutants: 0,
      survivingMutants: [],
      violations,
    };
  }

  return {
    passed: true,
    exitCode: 0,
    summary: `VERIFIED ${relTarget}: All doc verification gates passed.`,
    totalMutants: 0,
    killedMutants: 0,
    survivingMutants: [],
    violations: [],
  };
}

export async function detectDeletedDocClaimsAgainstRef(
  rootDir: string,
  baseRef: string,
): Promise<DeletedDocClaimEvent[]> {
  const absRoot = path.resolve(rootDir);
  const [gitSession, curSymbolIndex, pkgInfo, curAnalysis] = await Promise.all([
    createGitTimelineSession(absRoot),
    buildRepoSymbolIndex(absRoot),
    loadPackageManifestInfo(absRoot),
    analyzeDocClaims({ rootDir: absRoot }),
  ]);

  if (!gitSession.isGitRepo) return [];

  const overrides = new Map<string, string>();
  for (const curDoc of curAnalysis.parsedDocs) {
    const baseText = await gitSession.getFileTextAtCommit(baseRef, curDoc.file);
    if (baseText !== null && baseText !== curDoc.content) {
      overrides.set(curDoc.file, baseText);
    }
  }

  if (overrides.size === 0) return [];

  const baseAtCurrentAnalysis = await analyzeDocClaims({
    rootDir: absRoot,
    docFileOverrides: overrides,
  });

  const deletedEvents: DeletedDocClaimEvent[] = [];
  const seenKeys = new Set<string>();

  for (const [docFile] of overrides.entries()) {
    const baseDoc = baseAtCurrentAnalysis.parsedDocs.find((d) => d.file === docFile);
    const curDoc = curAnalysis.parsedDocs.find((d) => d.file === docFile);
    if (!baseDoc || !curDoc) continue;

    const baseFileClaims = baseAtCurrentAnalysis.docClaims.filter((c) => c.file === docFile);
    const curFileClaims = curAnalysis.docClaims.filter((c) => c.file === docFile);

    const aligned = await analyzeAlignedDocBlockClaims({
      headDoc: baseDoc,
      curDoc,
      headFileClaims: baseFileClaims,
      curFileClaims,
      curSymbolIndex,
      gitSession,
      rootDir: absRoot,
      pkgInfo,
    });

    for (const { headClaim, activeReferents } of aligned.deletedClaims) {
      const dedupKey = `${headClaim.file}:${headClaim.startLine}:${headClaim.rawText}`;
      if (!seenKeys.has(dedupKey)) {
        seenKeys.add(dedupKey);
        deletedEvents.push({
          file: headClaim.file,
          claimText: headClaim.text,
          rawText: headClaim.rawText,
          kind: headClaim.kind,
          line: headClaim.startLine,
          referent: activeReferents[0]!,
        });
      }
    }
  }

  return deletedEvents;
}

export async function verifyTargetWithMutants(options: VerifyOptions): Promise<VerifyResult> {
  const rootDir = path.resolve(options.rootDir);
  const contract = await loadArchitectureContract(rootDir, options.archConfigPath);
  if (isDocVerifyTarget(options.targetFile)) {
    return verifyDocTarget(options);
  }
  const absTarget = path.resolve(rootDir, options.targetFile);
  const relTarget = path.relative(rootDir, absTarget).replace(/\\/g, "/");

  const rootReal = await fs.realpath(rootDir);
  const targetReal = await fs.realpath(absTarget);
  const fromRoot = path.relative(rootReal, targetReal);
  if (relTarget === ".." || relTarget.startsWith("../") || path.isAbsolute(relTarget) ||
      fromRoot === ".." || fromRoot.startsWith(`..${path.sep}`) ||
      path.isAbsolute(fromRoot) || fromRoot.replace(/\\/g, "/") !== relTarget) {
    throw new Error("Verification target must be a regular, non-symlinked file within the repository");
  }
  const originalSource = await fs.readFile(absTarget, "utf8");
  const violations: string[] = [];
  const architectureViolations: string[] = [];
  if (options.arch || contract) {
    const graph = await analyzeArchitectureGraph(rootDir, contract);
    const module = graph.moduleByFile.get(relTarget);
    const cyclicModules = graph.cycles.find((cycle) => module !== undefined && cycle.modules.includes(module));
    for (const violation of graph.boundaryViolations) {
      if (violation.baselined) continue;
      const involvesTarget = violation.kind === "cycle"
        ? cyclicModules?.modules[0] === violation.from
        : violation.edges.some(({ from, to }) => from === relTarget || to === relTarget);
      if (involvesTarget) architectureViolations.push(`Boundary Violation: ${violation.reason}`);
    }
  }

  // Gate 1: Anti-gaming check against deleting business source branches
  if (!options.allowSourceChange) {
    const branchViolation = await checkAntiGamingSourceIntegrity(
      rootDir,
      relTarget,
      originalSource,
    );
    if (branchViolation) {
      violations.push(branchViolation);
    }
  }

  // Gate 2: AST outcome assertion check on target functions
  const astResult = await analyzeTestAstEvidence(rootDir);
  const targetFns = extractFunctionNamesInRange(
    originalSource,
    relTarget,
    options.startLine,
    options.endLine,
  );
  const associatedTestFiles = new Set<string>();
  for (const fnName of targetFns) {
    const ev = lookupFunctionAstEvidence(astResult, relTarget, fnName);
    if (ev) {
      for (const tf of ev.testFiles) associatedTestFiles.add(tf);
    }
    if (!ev || ev.assertionsOnOutcome === 0) {
      violations.push(
        `Anti-gaming gate triggered: function '${fnName}' in ${relTarget} has 0 outcome assertions in tests (pseudo-tested or untested).`,
      );
    }
  }

  if (options.oracle) {
    const bundle = await loadOracleBundle(rootDir, {
      expectationsPath: options.expectationsPath,
      defectsPath: options.defectsPath,
    });
    const sourceCommit = await lastCommitHash(rootDir, relTarget);
    for (const fnName of targetFns) {
      const ev = lookupFunctionAstEvidence(astResult, relTarget, fnName);
      const verdict = await assessSymbolOracle({
        rootDir,
        file: relTarget,
        symbol: fnName,
        testFiles: ev?.testFiles ?? [],
        bundle,
        sourceCommit,
      });
      if (verdict.contested) {
        violations.push(
          `Oracle contest: outcome assertion for '${fnName}' contradicts ${verdict.contestIds.join(", ")}. Do not rewrite the assertion literal to the current return value.`,
        );
      }
    }
  }

  if (violations.length > 0) {
    violations.push(...architectureViolations);
    return {
      passed: false,
      exitCode: 1,
      summary: `Verification FAILED for ${relTarget}:\n` + violations.map((v) => `  - ${v}`).join("\n"),
      totalMutants: 0,
      killedMutants: 0,
      survivingMutants: [],
      violations,
    };
  }

  const testCmd =
    options.testCmd ??
    (await detectDefaultTestCommand(rootDir, Array.from(associatedTestFiles), relTarget));

  // Gate 3: Targeted mutation verification (runs full operator + body clearance mutants when --mutants is set, or body clearance check by default)
  const allCandidates = generateCandidateMutations(
    originalSource,
    relTarget,
    options.startLine,
    options.endLine,
  );
  const candidates = options.mutants
    ? allCandidates
    : allCandidates.filter(
        (c) => Boolean(c.isBodyClearance) || c.mutated.includes("undefined as any"),
      );

  const survivingMutants: SurvivingMutant[] = [];
  let killedMutants = 0;
  let validMutantsCount = 0;
  let invalidMutants = 0;
  let inconclusiveMutants = 0;

  const workspace = await createVerificationWorkspace(rootDir);
  const workspaceTarget = path.join(workspace, relTarget);
  try {
    if (await fs.readFile(workspaceTarget, "utf8") !== originalSource) {
      throw new Error("Source changed while preparing verification workspace; retry");
    }
    if (await runCommandOutcome(testCmd, workspace) !== "passed") {
      const msg = `Baseline test command failed before mutation testing: ${testCmd}`;
      return {
        passed: false, exitCode: 1, summary: [msg, ...architectureViolations].join("\n"),
        totalMutants: 0, killedMutants: 0, survivingMutants: [], violations: [msg, ...architectureViolations],
      };
    }
    for (const candidate of candidates) {
      if (await fs.realpath(workspaceTarget) !== path.join(await fs.realpath(workspace), relTarget)) {
        throw new Error("Test runner replaced the mutation target with a symlink");
      }
      await fs.writeFile(workspaceTarget, candidate.mutatedSource, "utf8");
      const outcome = await runCommandOutcome(testCmd, workspace);
      if (outcome === "invalid") {
        invalidMutants++;
        continue;
      }
      if (outcome === "inconclusive") {
        inconclusiveMutants++;
        violations.push(`Inconclusive mutant [${candidate.id}] at ${relTarget}:${candidate.line}: test process timed out, terminated or failed to run.`);
        continue;
      }
      validMutantsCount++;
      if (outcome === "passed") {
        survivingMutants.push({
          id: candidate.id, line: candidate.line, original: candidate.original,
          mutated: candidate.mutated, testsRun: 1, killed: false,
        });
      } else {
        killedMutants++;
      }
    }
  } finally {
    // The user's checkout was never modified, even if execution is interrupted.
    await fs.rm(workspace, { recursive: true, force: true });
  }

  if (await fs.readFile(absTarget, "utf8") !== originalSource) {
    violations.push("Original source changed during verification; rerun against the current version.");
  }
  if (validMutantsCount === 0) {
    violations.push("No valid mutants were evaluated; verification is inconclusive.");
  }

  if (violations.length > 0 || survivingMutants.length > 0 || architectureViolations.length > 0) {
    violations.push(...architectureViolations);
    for (const sm of survivingMutants) {
      violations.push(
        `Surviving mutant [${sm.id}] at ${relTarget}:${sm.line}: '${sm.original}' -> '${sm.mutated}' survived test suite.`,
      );
    }
    return {
      passed: false,
      exitCode: 1,
      summary:
        `Verification FAILED for ${relTarget}: ${survivingMutants.length} mutant(s) survived (${killedMutants}/${validMutantsCount} killed).\n` +
        violations.map((v) => `  - ${v}`).join("\n"),
      totalMutants: validMutantsCount,
      invalidMutants, inconclusiveMutants,
      killedMutants,
      survivingMutants,
      violations,
    };
  }

  return {
    passed: true,
    exitCode: 0,
    summary: `VERIFIED ${relTarget}: All ${killedMutants}/${validMutantsCount} mutants killed and anti-gaming gates passed.`,
    totalMutants: validMutantsCount,
    invalidMutants, inconclusiveMutants,
    killedMutants,
    survivingMutants: [],
    violations: [],
  };
}
