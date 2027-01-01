# 2027-01-01 — Evidence must identify the implementation

**Motivation.** Duan et al., [AgenticOps: Accepting the Work of Coding Agents on Evidence, Not Agreement](https://arxiv.org/abs/2612.45715v1), submitted 2026-12-29, report that only one of 14 implementations passing all their authors' tests also passed all hidden tests (21 implementations, seven projects). That is a small, different study, not an evaluation of CodeFog. It motivates checking the identity and scope of evidence instead of reading a green result as acceptance.

**Question.** Can a test of one module lend outcome evidence to another module with a common function name? The previous day's PR #56 also exposed the inverse problem: assertions through a public re-export were not always associated with the implementation for freshness.

**Baseline:** main `9d45f3af3c15854490b5795d64948e1601f15036`. A controlled JS fixture contains two unrelated exports named `normalize` (one trims, one lowercases). Setup executes the second without checking its result. A test checks only the first. Node's test runner generates actual LCOV; both functions are fully executed. Changing only the route by which the first function is imported produces the following CLI results (state / outcome assertion count):

| Import route to A | Baseline A | Baseline B | Candidate A | Candidate B |
| --- | --- | --- | --- | --- |
| Direct | verified / 1 | verified / 1 | verified / 1 | weak-evidence / 0 |
| Named re-export | verified / 1 | verified / 1 | weak-evidence / 0 | weak-evidence / 0 |
| Renamed re-export | weak-evidence / 0 | weak-evidence / 0 | weak-evidence / 0 | weak-evidence / 0 |

No mutation run or agent behavior measurement is implied. The baseline directly demonstrated a false attribution, not simply low coverage. The named re-export's apparent success also incorrectly credited B. Exact associations are retained when both implementations have assertions.

**Change.** Reuse TS/JS function definitions already present in the static call graph. For the same name in multiple source files, prefer exact file + symbol evidence; refuse name-only fallback at lookup and during graph propagation for those definitions. No new compiler pass, gate, field in the report schema, or cross-language change in policy. See `tests/evidence-file-identity.test.ts` for real coverage and a downstream helper control; on the unchanged baseline two of the four new cases failed.

**Limit.** This deliberately leaves ambiguous re-exports unverified rather than guessing provenance, even where a real assertion exists. It does not resolve re-export chains, project path aliases, same-file method collisions, or all ambiguous call graph edges. Unclassified names still have existing fallback heuristics. A future narrowly scoped resolver should compare direct, explicit re-export/rename, namespace/wildcard, ambiguous and unresolved references against independent execution evidence before reinstating credit. Do not use a higher score as the acceptance condition.
