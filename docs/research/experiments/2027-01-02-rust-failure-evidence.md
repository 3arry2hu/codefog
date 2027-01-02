# 2027-01-02 — Keep the failing observation

**Motivation.** Asgari's [Towards Reliable Evaluation of AI Systems for Code](https://arxiv.org/abs/2612.09169) (Dec 5, 2026) studies evaluation cost and robustness, including repeated runs; its techniques are not a diagnosis of CodeFog. [GitHub's rerun documentation](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs) confirms that reruns preserve the original SHA/ref. Same revision does not imply identical runtime conditions.

**Observed.** On Jan 1, [PR #57](https://github.com/3arry2hu/codefog/pull/57) and its main merge each failed the first Rust executable-docs test once, then passed a full same-revision rerun. The two failed test durations were 22.2 s and 27.0 s; successful reruns were 17.0 s and 13.2 s. These are whole-test durations, not Cargo subprocess durations. The Rust runner has a 20 s per-call default, but the failing assertion printed only `expected 'fog-returned' to be 'verified'`. Neither a timeout, cold-cache cause, nor a Rust implementation defect is established. CI records: [PR first](https://github.com/3arry2hu/codefog/actions/runs/53067191524/job/164325954980), [PR rerun](https://github.com/3arry2hu/codefog/actions/runs/53067191524/job/164326576461), [main first](https://github.com/3arry2hu/codefog/actions/runs/53067637561/job/164327417257), [main rerun](https://github.com/3arry2hu/codefog/actions/runs/53067637561/job/164328056895).

**Question.** Can the first failed assertion retain existing diagnostics for both blocks without changing the test's pass criteria or the runner? Baseline `974d6e01c921d6804fd96672a38ea131a4dd02ee`. Only the first test's two assertion messages change; the messages identify each claim by file, line, state and existing bounded `executionOutput` (or explicitly absent output).

**Controlled negative check.** No Cargo toolchain was available locally. In an isolated temporary directory, prepend a simulated failing `cargo` to PATH and set CARGO_HOME to that directory (with executable in `bin/cargo`). It reports a fixture version for `--version`, and for `run` prints one of two distinctive errors to stderr, then exits 101. It is never used for normal tests or CI. Execute the genuine integration test with `npm test -- tests/ticket27-run-docs-rust.test.ts -t 'wraps rust code blocks'` against both revisions. For example, the stub's `run` branch is:

```sh
if grep -q 'assert_eq!' src/main.rs; then
  echo 'error: CODEFOG_FIXTURE_ASSERT_BLOCK_FAILURE' >&2
else
  echo 'error: CODEFOG_FIXTURE_PRINT_BLOCK_FAILURE' >&2
fi
exit 101
```

| Same two failing subprocess observations | Baseline | Candidate |
| --- | --- | --- |
| Test exit | 1 | 1 |
| Assertion mismatch | fog-returned vs verified | fog-returned vs verified |
| Both error markers in first failure | Neither | Both (`README.md:3`, `README.md:8`) |

A separate disposable Rust crate with the same two blocks, using the built CLI (`--docs --run-docs --json --fail-on doc-returned`) and the same simulated failure, exited 1 with two `fog-returned` claims and both markers in `executionOutput`. The CLI diagnostic was already available; the test had hidden it.

**Limit / next decision.** This demonstrated a diagnostic improvement, not successful Rust compilation or reproduction of Jan 1's intermittent defect. Actual Rust must still run in CI. No timeout, retry, gate, production code or score changed. If the intermittent failure recurs, retain both claim diagnostics and distinguish compile/runtime errors, missing tooling and termination before proposing a fix. The existing summary's wording for killed/SIGTERM processes is not proof of a deadline, and a green rerun does not erase an earlier failure.
