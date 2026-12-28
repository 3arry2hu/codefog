import * as fs from "node:fs/promises";
import * as path from "node:path";
import { findFilesByExtensionInRepo, loadGitignoreMatchers } from "./path-utils.js";
import {
  extractPolyglotFunctionSpans,
  getPolyglotAdapter,
  isPolyglotSourceFile,
} from "./polyglot.js";

export interface CoverageBranchEntry {
  line: number;
  block: number;
  branch: number;
  taken: number;
  /** Stable identity for Go coverage blocks (not condition branches). */
  blockKey?: string;
}

export interface CoverageFunctionEntry {
  name: string;
  line: number;
  hits: number;
}

export interface CoverageFileRecord {
  file: string;
  lines: Map<number, number>;
  branches: CoverageBranchEntry[];
  functions: CoverageFunctionEntry[];
  linesFound: number;
  linesHit: number;
  branchesFound: number;
  branchesHit: number;
  format?: "lcov" | "go" | "jacoco";
  version?: string;
  lineChecksums?: Map<number, string>;
}

/** @deprecated Prefer language-neutral `CoverageBranchEntry`. */
export type LcovBranchEntry = CoverageBranchEntry;
/** @deprecated Prefer language-neutral `CoverageFunctionEntry`. */
export type LcovFunctionEntry = CoverageFunctionEntry;
/** @deprecated Prefer language-neutral `CoverageFileRecord`. */
export type LcovFileRecord = CoverageFileRecord;

export function normalizeRepoRelativePath(
  filePath: string,
  rootDir: string,
  goModulePrefix?: string,
): string {
  const normalized = filePath.replace(/\\/g, "/");
  const normalizedRoot = rootDir.replace(/\\/g, "/").replace(/\/+$/, "");
  if (normalized.startsWith(normalizedRoot + "/")) {
    return normalized.slice(normalizedRoot.length + 1);
  }
  if (goModulePrefix && normalized.startsWith(goModulePrefix + "/")) {
    return normalized.slice(goModulePrefix.length + 1);
  }
  return normalized.replace(/^\.\//, "");
}

export function parseLcov(content: string, rootDir: string): Map<string, LcovFileRecord> {
  const records = new Map<string, LcovFileRecord>();
  let current: LcovFileRecord | null = null;
  let fnMap = new Map<string, LcovFunctionEntry>();

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith("SF:")) {
      const rel = normalizeRepoRelativePath(line.slice(3).trim(), rootDir);
      current = records.get(rel) ?? {
        file: rel,
        format: "lcov",
        lines: new Map<number, number>(),
        branches: [],
        functions: [],
        linesFound: 0,
        linesHit: 0,
        branchesFound: 0,
        branchesHit: 0,
      };
      fnMap = new Map(current.functions.map((f) => [f.name, f]));
      records.set(rel, current);
      continue;
    }

    if (!current) continue;

    if (line === "end_of_record") {
      current.linesFound = current.lines.size;
      current.linesHit = Array.from(current.lines.values()).filter((v) => v > 0).length;
      const byBranch = new Map<string, CoverageBranchEntry>();
      for (const branch of current.branches) {
        const key = `${branch.line}:${branch.block}:${branch.branch}`;
        const previous = byBranch.get(key);
        byBranch.set(key, { ...branch, taken: Math.max(branch.taken, previous?.taken ?? 0) });
      }
      current.branches = [...byBranch.values()];
      current.branchesFound = current.branches.length;
      current.branchesHit = current.branches.filter((b) => b.taken > 0).length;
      current = null;
      continue;
    }

    if (line.startsWith("VER:")) {
      const version = line.slice(4).trim();
      if (current.version && current.version !== version) {
        throw new Error(`Conflicting LCOV source versions for ${current.file}`);
      }
      if (version) current.version = version;
      continue;
    }

    if (line.startsWith("FN:")) {
      const rest = line.slice(3);
      const commaIdx = rest.indexOf(",");
      if (commaIdx !== -1) {
        const lineNum = Number.parseInt(rest.slice(0, commaIdx), 10);
        const name = rest.slice(commaIdx + 1).trim();
        if (Number.isFinite(lineNum) && name && !fnMap.has(name)) {
          const entry: LcovFunctionEntry = { name, line: lineNum, hits: 0 };
          fnMap.set(name, entry);
          current.functions.push(entry);
        }
      }
      continue;
    }

    if (line.startsWith("FNDA:")) {
      const rest = line.slice(5);
      const commaIdx = rest.indexOf(",");
      if (commaIdx !== -1) {
        const hits = Number.parseInt(rest.slice(0, commaIdx), 10);
        const name = rest.slice(commaIdx + 1).trim();
        const existing = fnMap.get(name);
        if (existing && Number.isFinite(hits)) {
          existing.hits += hits;
        }
      }
      continue;
    }

    if (line.startsWith("DA:")) {
      const parts = line.slice(3).split(",");
      const lineNum = Number.parseInt(parts[0] ?? "", 10);
      const hits = Number.parseInt(parts[1] ?? "0", 10);
      if (Number.isFinite(lineNum) && Number.isFinite(hits)) {
        const prev = current.lines.get(lineNum) ?? 0;
        current.lines.set(lineNum, prev + Math.max(0, hits));
        const checksum = parts[2]?.trim();
        if (checksum) {
          current.lineChecksums ??= new Map();
          const prior = current.lineChecksums.get(lineNum);
          if (prior && prior !== checksum) throw new Error(`Conflicting LCOV checksum for ${current.file}:${lineNum}`);
          current.lineChecksums.set(lineNum, checksum);
        }
      }
      continue;
    }

    if (line.startsWith("BRDA:")) {
      const parts = line.slice(5).split(",");
      const lineNum = Number.parseInt(parts[0] ?? "", 10);
      const block = Number.parseInt(parts[1] ?? "0", 10);
      const branch = Number.parseInt(parts[2] ?? "0", 10);
      const takenRaw = (parts[3] ?? "-").trim();
      const taken = takenRaw === "-" ? 0 : Number.parseInt(takenRaw, 10) || 0;
      if (Number.isFinite(lineNum)) {
        current.branches.push({ line: lineNum, block, branch, taken });
      }
    }
  }

  return records;
}

export function parseGoCoverProfile(
  content: string,
  rootDir: string,
  goModulePrefix?: string,
  repoGoFiles?: string[],
): Map<string, LcovFileRecord> {
  const records = new Map<string, LcovFileRecord>();
  const lineRe = /^(.+):(\d+)\.(\d+),(\d+)\.(\d+)\s+(\d+)\s+(\d+)$/;
  let branchSeq = 0;
  const sortedGoFiles = repoGoFiles
    ? [...repoGoFiles].sort((a, b) => b.length - a.length)
    : undefined;

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("mode:")) continue;

    const m = lineRe.exec(line);
    if (!m) continue;

    const rawFile = m[1]!;
    const startLine = Number.parseInt(m[2]!, 10);
    const endLine = Number.parseInt(m[4]!, 10);
    const count = Number.parseInt(m[7]!, 10);

    let rel = normalizeRepoRelativePath(rawFile, rootDir, goModulePrefix);
    if (sortedGoFiles && !sortedGoFiles.includes(rel)) {
      const matched = sortedGoFiles.find((f) => rel === f || rel.endsWith(`/${f}`));
      if (matched) rel = matched;
    }
    let current = records.get(rel);
    if (!current) {
      current = {
        file: rel,
        format: "go",
        lines: new Map<number, number>(),
        branches: [],
        functions: [],
        linesFound: 0,
        linesHit: 0,
        branchesFound: 0,
        branchesHit: 0,
      };
      records.set(rel, current);
    }

    for (let ln = startLine; ln <= endLine; ln++) {
      const prev = current.lines.get(ln) ?? 0;
      current.lines.set(ln, Math.max(prev, count));
    }

    current.branches.push({
      line: startLine,
      block: branchSeq,
      branch: branchSeq++,
      taken: count,
      blockKey: `${m[2]}.${m[3]},${m[4]}.${m[5]}`,
    });
  }

  for (const rec of records.values()) {
    rec.linesFound = rec.lines.size;
    rec.linesHit = Array.from(rec.lines.values()).filter((v) => v > 0).length;
    rec.branchesFound = rec.branches.length;
    rec.branchesHit = rec.branches.filter((b) => b.taken > 0).length;
  }

  return records;
}

export async function parseJacocoXml(
  content: string,
  rootDir: string,
): Promise<Map<string, LcovFileRecord>> {
  const records = new Map<string, LcovFileRecord>();
  const javaFiles = await findFilesByExtensionInRepo(rootDir, rootDir, ".java");

  const pkgRe = /<package\s+name="([^"]*)"[^>]*>([\s\S]*?)<\/package>/g;
  let pm: RegExpExecArray | null;

  while ((pm = pkgRe.exec(content)) !== null) {
    const pkgName = pm[1]!.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    const pkgBody = pm[2]!;

    const sfRe = /<sourcefile\s+name="([^"]+)"[^>]*>([\s\S]*?)<\/sourcefile>/g;
    let sfm: RegExpExecArray | null;

    while ((sfm = sfRe.exec(pkgBody)) !== null) {
      const fileName = sfm[1]!;
      const sfBody = sfm[2]!;
      const suffix = pkgName ? `${pkgName}/${fileName}` : fileName;

      // Match against scanned repo Java files (e.g. `src/main/java/com/acme/Order.java` or `services/ledger/src/main/java/com/acme/Ledger.java`)
      const matchedRel =
        javaFiles.find(
          (f) => f === suffix || f.endsWith(`/${suffix}`),
        ) ?? `src/main/java/${suffix}`;

      const record: LcovFileRecord = {
        file: matchedRel,
        format: "jacoco",
        lines: new Map<number, number>(),
        branches: [],
        functions: [],
        linesFound: 0,
        linesHit: 0,
        branchesFound: 0,
        branchesHit: 0,
      };

      const lineTagRe = /<line\s+([^/>]+)\/?>/g;
      let lm: RegExpExecArray | null;
      let branchBlock = 0;

      while ((lm = lineTagRe.exec(sfBody)) !== null) {
        const attrs = lm[1]!;
        const getAttr = (k: string): number => {
          const m = new RegExp(`\\b${k}="(\\d+)"`).exec(attrs);
          return m ? Number.parseInt(m[1]!, 10) : 0;
        };
        const nr = getAttr("nr");
        const ci = getAttr("ci");
        const mb = getAttr("mb");
        const cb = getAttr("cb");
        if (nr <= 0) continue;

        record.lines.set(nr, ci > 0 ? ci : 0);

        const totalBranches = mb + cb;
        if (totalBranches > 0) {
          for (let b = 0; b < cb; b++) {
            record.branches.push({
              line: nr,
              block: branchBlock,
              branch: b,
              taken: 1,
            });
          }
          for (let b = 0; b < mb; b++) {
            record.branches.push({
              line: nr,
              block: branchBlock,
              branch: cb + b,
              taken: 0,
            });
          }
          branchBlock++;
        }
      }

      record.linesFound = record.lines.size;
      record.linesHit = Array.from(record.lines.values()).filter((v) => v > 0).length;
      record.branchesFound = record.branches.length;
      record.branchesHit = record.branches.filter((b) => b.taken > 0).length;

      records.set(matchedRel, record);
    }
  }

  return records;
}

async function readGoModulePrefix(rootDir: string): Promise<string | undefined> {
  let current = path.resolve(rootDir);
  while (true) {
    try {
      const goMod = await fs.readFile(path.join(current, "go.mod"), "utf8");
      const m = /^\s*module\s+(\S+)/m.exec(goMod);
      if (m?.[1]) {
        const modName = m[1].replace(/\/+$/, "");
        const subRel = path.relative(current, rootDir).replace(/\\/g, "/");
        return subRel && !subRel.startsWith("..") ? `${modName}/${subRel}` : modName;
      }
    } catch {
      // check parent directory
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
}

async function synthesizeZeroHitRecordsFromRepo(
  rootDir: string,
  out: Map<string, LcovFileRecord>,
): Promise<void> {
  const exts = [".go", ".rs", ".java", ".ts", ".tsx", ".js", ".jsx", ".mjs"];
  const allFiles: string[] = [];
  for (const ext of exts) {
    const found = await findFilesByExtensionInRepo(rootDir, rootDir, ext);
    allFiles.push(...found);
  }
  const gitignoreMatchers = await loadGitignoreMatchers(rootDir);

  for (const rel of allFiles) {
    const isTsJsSource =
      /\.(ts|tsx|js|jsx|mjs)$/.test(rel) &&
      !rel.endsWith(".d.ts") &&
      !/\.(test|spec)\.(ts|tsx|js|jsx|mjs)$/.test(rel) &&
      !/(?:^|\/)[^/]+\.config\.(ts|js|mjs)$/.test(rel);
    if (!isTsJsSource && !isPolyglotSourceFile(rel)) continue;
    if (out.has(rel)) continue;
    if (gitignoreMatchers.some((re) => re.test(rel))) continue;

    let content = "";
    try {
      content = await fs.readFile(path.join(rootDir, rel), "utf8");
    } catch {
      continue;
    }
    const rawLines = content.split(/\r?\n/);
    const lines = new Map<number, number>();
    const functions: LcovFunctionEntry[] = [];

    if (isPolyglotSourceFile(rel)) {
      const spans = extractPolyglotFunctionSpans(content, rel);
      for (const s of spans) {
        functions.push({ name: s.name, line: s.startLine, hits: 0 });
        for (let ln = s.startLine; ln <= s.endLine; ln++) {
          const text = (rawLines[ln - 1] ?? "").trim();
          if (
            !text ||
            text.startsWith("//") ||
            text.startsWith("/*") ||
            text.startsWith("*") ||
            text === "{" ||
            text === "}"
          ) {
            continue;
          }
          lines.set(ln, 0);
        }
      }
      const adapter = getPolyglotAdapter(rel);
      if (adapter?.filterProductionLines && spans.length > 0) {
        adapter.filterProductionLines(lines, spans);
      }
    } else {
      rawLines.forEach((rawLine, idx) => {
        const text = rawLine.trim();
        if (
          !text ||
          text.startsWith("//") ||
          text.startsWith("/*") ||
          text.startsWith("*") ||
          text === "{" ||
          text === "}"
        ) {
          return;
        }
        lines.set(idx + 1, 0);
      });
    }

    if (lines.size === 0) continue;

    out.set(rel, {
      file: rel,
      lines,
      branches: [],
      functions,
      linesFound: lines.size,
      linesHit: 0,
      branchesFound: 0,
      branchesHit: 0,
    });
  }
}

const COVERAGE_RECIPES: ReadonlyArray<{ label: string; test: RegExp; command: string }> = [
  {
    label: "TypeScript/JavaScript",
    test: /\.(ts|tsx|js|jsx|mjs)$/,
    command: "vitest run --coverage.enabled=true --coverage.reporter=lcov",
  },
  { label: "Go", test: /\.go$/, command: "go test -coverprofile=coverage.out ./..." },
  {
    label: "Rust",
    test: /\.rs$/,
    command: "cargo llvm-cov --lcov --output-path coverage/lcov.info",
  },
  { label: "Java", test: /\.java$/, command: "mvn test jacoco:report" },
];

function formatNoCoverageWarning(sourceFiles: Iterable<string>): string {
  const files = Array.from(sourceFiles);
  const recipes = COVERAGE_RECIPES.filter((r) => files.some((f) => r.test.test(f)));
  return [
    "No coverage report found (looked for coverage/lcov.info, coverage.out and JaCoCo XML). Results reflect Git history and test syntax only; every line counts as fog. Generate coverage first, or pass --coverage <path>:",
    ...recipes.map((r) => `  ${r.label}: ${r.command}`),
  ].join("\n");
}

function toRootRelative(rootDir: string, absPath: string): string {
  return path.relative(rootDir, absPath).replace(/\\/g, "/") || absPath;
}

async function findSourceNewerThan(
  rootDir: string,
  relPaths: Iterable<string>,
  thresholdMs: number,
): Promise<{ file: string; mtimeMs: number } | undefined> {
  let newest: { file: string; mtimeMs: number } | undefined;
  for (const rel of relPaths) {
    try {
      const { mtimeMs } = await fs.stat(path.join(rootDir, rel));
      if (mtimeMs > thresholdMs && (!newest || mtimeMs > newest.mtimeMs)) {
        newest = { file: rel, mtimeMs };
      }
    } catch {
      // coverage may reference files that no longer exist
    }
  }
  return newest;
}

/** Combine independent reports for the same source with conservative hit counts.
 *  JaCoCo XML has per-line counts, not individual branch identities. Its
 *  maximum observed covered count is a lower bound on union coverage.
 */
function mergeCoverageRecord(a: CoverageFileRecord, b: CoverageFileRecord): CoverageFileRecord {
  if (a.format !== b.format) {
    throw new Error(`Cannot merge different coverage formats for ${a.file}; use one format per source file.`);
  }
  if (a.version && b.version && a.version !== b.version) {
    throw new Error(`Conflicting LCOV source versions for ${a.file}`);
  }
  const lineChecksums = new Map(a.lineChecksums);
  for (const [line, checksum] of b.lineChecksums ?? []) {
    const previous = lineChecksums.get(line);
    if (previous && previous !== checksum) throw new Error(`Conflicting LCOV checksum for ${a.file}:${line}`);
    lineChecksums.set(line, checksum);
  }
  const lines = new Map(a.lines);
  for (const [line, hits] of b.lines) lines.set(line, Math.max(lines.get(line) ?? 0, hits));
  const functions = new Map<string, CoverageFunctionEntry>();
  for (const fn of [...a.functions, ...b.functions]) {
    const key = `${fn.line}:${fn.name}`;
    const previous = functions.get(key);
    functions.set(key, { ...fn, hits: Math.max(fn.hits, previous?.hits ?? 0) });
  }
  const branchMap = new Map<string, CoverageBranchEntry>();
  if (a.format === "jacoco") {
    // The XML doesn't identify individual branches. Never add covered counts
    // across runs, since exactly the same branches may have executed.
    const counts = (record: CoverageFileRecord) => {
      const byLine = new Map<number, { total: number; hit: number }>();
      for (const branch of record.branches) {
        const c = byLine.get(branch.line) ?? { total: 0, hit: 0 };
        c.total++;
        if (branch.taken > 0) c.hit++;
        byLine.set(branch.line, c);
      }
      return byLine;
    };
    const left = counts(a);
    const right = counts(b);
    for (const line of new Set([...left.keys(), ...right.keys()])) {
      const aCount = left.get(line);
      const bCount = right.get(line);
      if (aCount && bCount && aCount.total !== bCount.total) {
        throw new Error(`Conflicting JaCoCo branch counts for ${a.file}:${line}`);
      }
      const total = Math.max(aCount?.total ?? 0, bCount?.total ?? 0);
      const hit = Math.max(left.get(line)?.hit ?? 0, right.get(line)?.hit ?? 0);
      for (let branch = 0; branch < total; branch++) {
        branchMap.set(`${line}:${branch}`, { line, block: line, branch, taken: branch < hit ? 1 : 0 });
      }
    }
  } else {
    for (const branch of [...a.branches, ...b.branches]) {
      const key = branch.blockKey ?? `${branch.line}:${branch.block}:${branch.branch}`;
      const previous = branchMap.get(key);
      branchMap.set(key, { ...branch, taken: Math.max(branch.taken, previous?.taken ?? 0) });
    }
  }
  const branches = [...branchMap.values()].sort((a, b) =>
    a.line - b.line || (a.blockKey ?? "").localeCompare(b.blockKey ?? "") || a.block - b.block || a.branch - b.branch);
  return {
    ...a, version: a.version ?? b.version, lineChecksums,
    lines: new Map([...lines.entries()].sort(([x], [y]) => x - y)),
    branches: a.format === "go" ? branches.map((b, index) => ({ ...b, block: index, branch: index })) : branches, functions: [...functions.values()].sort((a, b) => a.line - b.line || a.name.localeCompare(b.name)),
    linesFound: lines.size, linesHit: [...lines.values()].filter(h => h > 0).length,
    branchesFound: branches.length, branchesHit: branches.filter(b => b.taken > 0).length,
  };
}

export interface LoadedCoverage {
  records: Map<string, LcovFileRecord>;
  mtimeMs?: number;
  /** Oldest contributing report per source (mtime is only a freshness hint). */
  mtimeMsByFile: Map<string, number>;
  warnings: string[];
  coverageAvailable: boolean;
}

export async function loadCoverageRecords(
  rootDir: string,
  explicitPaths?: string | string[],
  options?: { allowEmpty?: boolean },
): Promise<LoadedCoverage> {
  const goModulePrefix = await readGoModulePrefix(rootDir);
  let repoGoFiles: string[] | undefined;
  const candidateRelPaths: string[] = [];

  if (explicitPaths) {
    const rawItems = Array.isArray(explicitPaths) ? explicitPaths : [explicitPaths];
    for (const item of rawItems) {
      for (const p of item.split(",")) {
        if (p.trim()) candidateRelPaths.push(p.trim());
      }
    }
  }

  const resolvedPaths: string[] = [];
  if (candidateRelPaths.length > 0) {
    for (const p of candidateRelPaths) {
      resolvedPaths.push(path.resolve(rootDir, p));
    }
  } else {
    const defaults = [
      path.join(rootDir, "coverage", "lcov.info"),
      path.join(rootDir, "coverage.out"),
      path.join(rootDir, "target", "site", "jacoco", "jacoco.xml"),
      path.join(rootDir, "build", "reports", "jacoco", "test", "jacocoTestReport.xml"),
    ];
    for (const d of defaults) {
      try {
        await fs.access(d);
        resolvedPaths.push(d);
      } catch {
        // continue checking other default coverage paths
      }
    }
  }

  const merged = new Map<string, LcovFileRecord>();
  let latestMtimeMs: number | undefined;
  const mtimeMsByFile = new Map<string, number>();
  const reportSources: Array<{ path: string; mtimeMs: number; files: string[] }> = [];
  const missingPaths: string[] = [];

  for (const absPath of resolvedPaths) {
    let content = "";
    let reportMtimeMs: number;
    try {
      content = await fs.readFile(absPath, "utf8");
      const stat = await fs.stat(absPath);
      reportMtimeMs = stat.mtimeMs;
      latestMtimeMs = Math.max(latestMtimeMs ?? reportMtimeMs, reportMtimeMs);
    } catch {
      missingPaths.push(absPath);
      continue;
    }

    const trimmed = content.trimStart();
    let parsed: Map<string, LcovFileRecord>;
    if (trimmed.startsWith("mode:")) {
      if (!repoGoFiles) {
        repoGoFiles = await findFilesByExtensionInRepo(rootDir, rootDir, ".go");
      }
      parsed = parseGoCoverProfile(content, rootDir, goModulePrefix, repoGoFiles);
    } else if (trimmed.startsWith("<?xml") || trimmed.includes("<report")) {
      parsed = await parseJacocoXml(content, rootDir);
    } else {
      parsed = parseLcov(content, rootDir);
    }

    const rootReal = await fs.realpath(rootDir);
    for (const [rel, record] of parsed) {
      try {
        const resolved = await fs.realpath(path.resolve(rootDir, rel));
        const relative = path.relative(rootReal, resolved);
        if (path.isAbsolute(rel) || relative === ".." || relative.startsWith(`..${path.sep}`) ||
            path.isAbsolute(relative) || !(await fs.stat(resolved)).isFile() || record.lines.size === 0) {
          parsed.delete(rel);
        }
      } catch {
        parsed.delete(rel);
      }
    }
    reportSources.push({ path: absPath, mtimeMs: reportMtimeMs, files: [...parsed.keys()] });
    for (const [rel, rec] of parsed.entries()) {
      const previous = merged.get(rel);
      merged.set(rel, previous ? mergeCoverageRecord(previous, rec) : rec);
      mtimeMsByFile.set(rel, Math.min(mtimeMsByFile.get(rel) ?? reportMtimeMs, reportMtimeMs));
    }
  }

  if (missingPaths.length > 0) {
    const listed = missingPaths.map((p) => toRootRelative(rootDir, p)).join(", ");
    throw new Error(
      `Coverage file not found or unreadable: ${listed} (paths are resolved against ${rootDir})`,
    );
  }

  const reportedFileCount = merged.size;
  await synthesizeZeroHitRecordsFromRepo(rootDir, merged);

  if (merged.size === 0 && !options?.allowEmpty) {
    throw new Error(
      `No TypeScript/JavaScript, Go, Rust or Java source files found under ${rootDir}`,
    );
  }

  const warnings: string[] = [];
  for (const report of reportSources) {
    const stale = await findSourceNewerThan(rootDir, report.files, report.mtimeMs);
    if (stale) {
      warnings.push(
        `Coverage report ${toRootRelative(rootDir, report.path)} (generated ${new Date(report.mtimeMs).toISOString()}) is older than ${stale.file} (modified ${new Date(stale.mtimeMs).toISOString()}). Re-generate coverage so the results match the current code.`,
      );
    }
  }
  if (resolvedPaths.length === 0) {
    warnings.push(formatNoCoverageWarning(merged.keys()));
  } else if (reportedFileCount === 0) {
    const listed = resolvedPaths.map((p) => toRootRelative(rootDir, p)).join(", ");
    warnings.push(
      `Coverage report ${listed} matched no source files under ${rootDir}; every line counts as fog. Check that the report was generated from this directory.`,
    );
  }

  return {
    records: merged,
    mtimeMs: latestMtimeMs,
    mtimeMsByFile,
    warnings,
    coverageAvailable: reportedFileCount > 0,
  };
}
