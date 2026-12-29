---
name: codefog
description: Evaluate repository code quality and test trust with codefog, produce a structured five-state diagnosis (fog-returned, fog, self-proof-fog, weak-evidence, verified), and run a continuous test-strengthening, mutation-verification, and documentation-synchronization loop until the target Trust Score, Doc Trust Score, or zero-fog goal is reached. Use when the user asks to evaluate code or test quality, measure Trust Score or Doc Trust Score, clear code or doc fog, fix pseudo-tested or weak-evidence methods, or iteratively optimize repository verification.
---

# Codefog Quality Evaluation & Continuous Optimization Loop

Drive the repository from unverified or degraded test coverage to verified behavioral trust using `@barryzhu/codefog`. Execute the loop below in order: **Baseline Evaluation → Structured Conclusion → Iterative Optimization & Mutation Verification → Documentation Synchronization → Goal Convergence**.

---

## Step 1: Run Baseline Evaluation

1. **Generate fresh coverage data** for the repository's language stack (if not already present or if source/tests changed):
   - **TypeScript / JavaScript**: `npx vitest run --coverage.enabled=true --coverage.reporter=lcov` (or `npx jest --coverage`)
   - **Go**: `go test -coverprofile=coverage.out ./...`
   - **Rust**: `cargo llvm-cov --lcov --output-path coverage/lcov.info`
   - **Java**: `mvn test jacoco:report` (or `./gradlew test jacocoTestReport`)
2. **Execute `codefog`** to compute the five-state Fog Map and JSON report (add `--docs` when evaluating documentation claims):
   ```bash
   npx --yes @barryzhu/codefog@latest --docs --fail-on none
   ```
   To inspect machine-readable findings (`CF-xxxx`), run:
   ```bash
   npx --yes @barryzhu/codefog@latest --docs --json --fail-on none
   ```
   *(Note: `.codefog/report.html` is automatically generated on default runs.)*
3. Add `--arch` to inspect module dependencies and their downstream impact. A repository with `.codefog/architecture.json` enables this automatically. If a Knip report is available, add `--knip <path>` to identify unused files and exports in fog.

**Completion criterion**: You have the current `Trust Score`, `Doc Trust Score`, metrics breakdown, five-state LOC and Doc Claim counts, and the ranked list of `findings`.

---

## Step 2: Deliver Structured Evaluation Conclusion

Before editing any tests, present a concise evaluation conclusion to the user using this structure:

```markdown
## Codefog 评测结论 (Evaluation Summary)

- **Trust Score（信任分）**: <score>/100 （目标: <target>/100）
- **Doc Trust Score（文档信任分）**: <docScore>/100
- **核心指标**: 行覆盖 <line>% | 分支覆盖 <branch>% | 检验覆盖 (Checked) <checked>% | 伪测试方法 (Pseudo-tested): <count>
- **五态分布 (LOC)**:
  - `fog-returned` (回雾/高危退化): <n>
  - `fog` (未覆盖盲区): <n>
  - `self-proof-fog` (同提交自证雾): <n>
  - `weak-evidence` (弱证据/缺结果断言或分支不全): <n>
  - `verified` (已验证): <n>

### 核心风险热点与诊断 (Top Findings)
1. **[CF-xxxx] `<file>:<start>-<end>` (`<symbol>`)** — 状态: `<state>` | Risk: `<riskScore>`
   - **根因诊断**: <reason (e.g., 代码逻辑改动晚于测试 / 仅有非空存活性检查无业务值断言 / 分支未覆盖)>
   - **优化动作**: <suggestedAction>
```

### Target Goal Definition
Unless the user specifies a custom threshold, set the optimization target to:
1. **Zero `fog-returned`** (`locByState["fog-returned"] === 0` and `docClaimsByState["fog-returned"] === 0`)
2. **Zero `pseudoTestedMethods`** (`metrics.pseudoTestedMethods === 0`)
3. **`Trust Score >= 85`** (or resolve all high-risk findings with `riskScore >= 5.0`)
4. **Zero Oracle Contests** (`metrics.contestedOracles === 0`)

---

## Step 3: Continuous Optimization & Anti-Gaming Verification Loop

Iterate through the highest-risk findings in priority order (`fog-returned` → `fog` → `weak-evidence`). Skip every finding whose `agentReady` is `false`. Those are Coupled Assertions still in Self-proof Fog, or an Oracle Contest against an Independent Expectation or Historical Defect. Do not edit the outcome assertion literal to match the current return value. Stop and ask a human to confirm the expectation or defect record.

Check structural signals before changing tests or production code.

- **`dead-code-fog`**. Confirm whether the file or export is used, including indirect entry points. Delete confirmed dead code before adding evidence. Never add tests for confirmed dead code to raise Trust Score.
- **Unstable Hub**. Review its downstream dependencies and the scope of any Fog Returned before changing the hub.
- **Cognitive Complexity above 15 or error masking**. Refactor in small behavior-preserving steps. Run `codefog verify <file> --mutants` after each step.

### 3.1 Strengthen Test Evidence with Outcome Assertions
- Read the production function at `location.file` (`startLine`–`endLine`) and its associated test file.
- Write or update tests with explicit **Outcome Assertions** on concrete return values, state transitions, boundary conditions, and expected error payloads:
  - **TS/JS**: `expect(fn(input)).toEqual(expectedValue)` (replace shallow `toBeDefined()` / `toBeTruthy()`)
  - **Go**: compare concrete values (`if got != want`, `reflect.DeepEqual`, `cmp.Diff`, `require.Equal`; do not stop at `if err != nil` when the function also returns a domain value)
  - **Rust**: `assert_eq!(got, want)`, `matches!` (replace bare `.unwrap()` / `assert!(res.is_ok())`)
  - **Java**: `assertEquals(want, got)`, `assertThat(got).isEqualTo(want)` (replace bare `assertNotNull`)
- **Anti-gaming guardrail**: Keep production business branches intact. Never delete production conditional branches or weaken production logic to inflate coverage.

### 3.2 Run the Single-File Mutation Gate (`codefog verify`)
Immediately run the finding's acceptance command:
```bash
npx --yes @barryzhu/codefog@latest verify <file> --mutants --lines <startLine>-<endLine>
```
- **If `verify` exits with `1`**, read the entire diagnostic, not just the exit code or survivor count. A failed gate is not necessarily a surviving mutant:
  - **Surviving mutant / body-clearance survival**: inspect the reported mutation (e.g. `line 42: '<=' -> '<'`). Use an independent expected behavior to add an assertion that distinguishes the mutant from the intended behavior. If no behavioral difference can be established, record the unresolved case rather than inventing an expectation.
  - **Missing outcome assertions**: inspect the associated tests and add spec-backed assertions as in Step 3.1.
  - **Baseline test command failed**: diagnose the unmodified test suite, command and environment before attempting mutation testing. Fix genuine baseline defects; do not rewrite expectations merely to pass.
  - **Inconclusive mutation verification** (runner timeout, termination or failure to run, no valid mutants, or source changed): diagnose the runner, mutation scope or source revision. Zero surviving mutants does not establish a pass. Do not add assertions merely to clear an inconclusive result.
  - **Boundary Violation**: follow the reported reason and route the dependency through an allowed module or public entry point. For source-integrity or Oracle Contest failures, respect the anti-gaming and human-review rules above.
- Handle every reported reason, including mixed survivor and inconclusive results. Re-run only after addressing an actionable cause. Treat only exit `0` as a successful gate; if blocked or no evidence-based action remains, record the unresolved result and move to the next independent finding.

### 3.3 Refresh Coverage & Re-evaluate Repository State
After verifying the target file(s):
1. Re-run the language test coverage command (Step 1.1) so the coverage artifact reflects the new tests.
2. Re-run `npx --yes @barryzhu/codefog@latest --fail-on none`.
3. Compare the new `Trust Score`, `checkedCoveragePct`, and remaining `findings` against the target goal.

**Loop condition**: If the target goal is not yet met and actionable findings remain, immediately start the next iteration on the next highest-risk finding.

---

## Step 4: Documentation Synchronization Phase (文档同步阶段)

Once the code verification loop converges, enter the **文档同步 (Documentation Synchronization)** phase to resolve outdated documentation claims (`doc-fog-returned`) and conflicting AI instructions (`instruction-conflict`):

1. **Inspect documentation findings**:
   ```bash
   npx --yes @barryzhu/codefog@latest --docs --json --fail-on none
   ```
2. **Strict anti-gaming rules for documentation edits**:
   - 在文档同步阶段，Agent **只能修改文档**（严禁为了消除文档回雾而反向修改业务代码文件）。
   - 引用对象仍存在时，严禁直接删除 `fog-returned` 声明或将其改写为模糊描述（如“相关函数”）；若引用对象已改名，必须在同一块内替换为新名称。仅当引用对象确实已被删除时才允许删除对应声明。
   - 被修改块中的所有声明必须可解析；若开启 `--run-docs`，可执行代码块必须跑通。
3. **Run the Documentation Verification Gate (`codefog verify <doc.md>`)**:
   Every modified documentation file must pass `codefog verify <doc.md>`:
   ```bash
   npx --yes @barryzhu/codefog@latest verify <doc.md> --lines <startLine>-<endLine>
   ```
   *(Or run `codefog verify <doc.md>` on the whole document; add `--run-docs` when verifying runnable code blocks.)*

---

## Step 5: Final Convergence Report

Run the convergence gate before reporting. Use `--fail-on returned` for code and `--docs --fail-on returned,doc-returned` when documentation is in scope. If the repository has an Architecture Contract, use `--fail-on returned,arch-violation` and append `,doc-returned` when documentation is in scope. After the gate exits `0` and the target goal is met, report the following.

- **Trust Score Delta**: `<before> → <after> (+<delta>)`
- **Doc Trust Score Delta**: `<before> → <after> (+<delta>)`
- **Checked Coverage Delta**: `<before>% → <after>%`
- **Findings Resolved**: list each `CF-xxxx` code and documentation finding transition (e.g. `fog-returned → verified` / `weak-evidence`) and the verification results from `codefog verify`.
- **Visual Fog Map**: remind the user they can open `.codefog/report.html` (or run `npx @barryzhu/codefog@latest --open`) to inspect the updated interactive Fog Map.
