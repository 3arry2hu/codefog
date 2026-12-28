type OptionSpecs = Record<string, string>;

const FLAG = "";
const OPTIONAL = "?";

const common: OptionSpecs = {
  "--help": FLAG, "-h": FLAG, "--version": FLAG, "-v": FLAG, "--root": "path",
};
const evidence: OptionSpecs = {
  "--arch": FLAG, "--arch-config": "path", "--run-docs": FLAG,
  "--expectations": "path", "--defects": "path",
};
const scan: OptionSpecs = {
  ...common, ...evidence,
  "--json": FLAG, "--docs": FLAG, "--check-external-links": FLAG, "--open": FLAG,
  "--coverage": "path", "--lcov": "path", "--require-mutation": FLAG, "--mutation-report": "path", "--stryker": "path",
  "--sarif": "path", "--knip": "path", "--libyear": "path", "--diff": "base ref",
  "--html": "path", "--fail-on": "policy", "--pr-comment": OPTIONAL,
};
const verify: OptionSpecs = {
  ...common, ...evidence,
  "--mutants": FLAG, "--oracle": FLAG, "--allow-source-change": FLAG,
  "--lines": "line range", "--test-cmd": "test command",
};
const install: OptionSpecs = {
  ...common,
  "--install-skill": OPTIONAL, "--global": FLAG, "-g": FLAG,
  "--agent": "agent name", "--agents": "agent name", "--target": "agent name",
};

// One insertion, deletion, substitution or adjacent transposition.
function isNearSpelling(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length < b.length) return a.slice(i) === b.slice(i + 1);
  if (a.length > b.length) return a.slice(i + 1) === b.slice(i);
  return a.slice(i + 1) === b.slice(i + 1) ||
    (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
}

export function parseCliArguments(raw: string[], npmInstallSkill: boolean, warn: (s: string) => void) {
  const first = raw.find(token => token !== "--");
  const installing = npmInstallSkill || ["install-skill", "init-skill", "skill"].includes(first ?? "") ||
    raw.some(token => token === "--install-skill" || token.startsWith("--install-skill="));
  const specs = installing ? install : first === "verify" ? verify : scan;
  const args: { arg: string; value: string }[] = [];
  for (let i = 0; i < raw.length; i++) {
    const token = raw[i]!;
    // Older npx passes its separator through to the executable.
    if (token === "--") continue;
    if (!token.startsWith("-")) {
      args.push({ arg: token, value: "" });
      continue;
    }
    const equals = token.startsWith("--") ? token.indexOf("=") : -1;
    const arg = equals < 0 ? token : token.slice(0, equals);
    const kind = specs[arg];
    if (kind === undefined) {
      const matches = Object.keys(specs).filter(name => isNearSpelling(arg, name));
      const hint = matches.length === 1 ? ` Did you mean '${matches[0]}'?` : "";
      warn(`[codefog] Warning: Unknown option '${arg}'.${hint}\n`);
      continue;
    }
    let value = equals < 0 ? "" : token.slice(equals + 1);
    if (kind) {
      const next = raw[i + 1];
      if (equals < 0 && next !== undefined) {
        const nextName = next.split("=", 1)[0]!;
        const isOption = next.startsWith("--") || (next.startsWith("-") &&
          (kind === OPTIONAL || specs[nextName] !== undefined));
        if (!isOption) value = raw[++i]!;
      }
      if (kind !== OPTIONAL && !value) throw new Error(`${arg} requires a ${kind} value.`);
    }
    args.push({ arg, value });
  }
  return { args, installing, verifying: first === "verify" };
}
