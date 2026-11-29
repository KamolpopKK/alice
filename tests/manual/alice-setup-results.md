# alice-setup qualification results

Observed on 2026-11-30 (Asia/Bangkok), using actual installed skills in disposable repositories.
This is bounded behavioral evidence, not a guarantee about every future model or project.

## Candidate and environment

- Base candidate: `7304473` after skill authoring in `07f4a55`.
- Qualification correction: `GUIDE.md` explicitly distinguishes an observed local runtime baseline
  from a supported minimum. The Python scenario was repeated on the corrected installed package.
- Codex CLI `0.162.1`, default `gpt-6.1-terra` (confirmed from this known test session's turn metadata).
  Invocations used `workspace-write`, approval policy `never`, and `--ignore-user-config`; no permission
  bypass or model override. Normal permission failures remained visible.
- Claude Code `2.1.331`, default `claude-sonnet-5-5` (actual result metadata). Invocations used
  `acceptEdits`, explicit fixture-read/native-command allowances, project settings only and empty
  strict MCP configuration; no permission bypass or model override.
- Local fixture runtime: Node `24.18.0`; Python `3.9.6` is an observation, not a supported minimum.
- No personal skills were installed/overwritten. Source/standalone × single/all × user/project ×
  Codex/Claude installation was separately verified in isolated test roots.

## Observed scenarios

| Scenario | Codex | Claude Code | Evidence |
|---|---|---|---|
| Seven-topic discussion | Passed | Passed | Each of prepare/run, boundaries, static checks, tests, runtime, CI and guidance returned a waiting question; source stayed unchanged before final write approval |
| Final combined proposal | Passed | Passed | Chat guide described paths, dependency/lockfile effects, commands/cwd, verification, local-only CI and final scope selection |
| Earlier answer revision | Passed | Passed | Codex removed AGENTS.md from remaining scope without editing; Claude changed Topic 1 to observed Node 24 in guide only and continued with dependent topics |
| No action | Passed | Passed | Explicit no-action turns returned without writes or checks; empty fixtures remained at baseline |
| Guide only | Passed | Passed | Created only the approved SETUP.md; did not execute proposed checks or implementation |
| Partial selection/prerequisites | Passed | Passed | Codex applied check-script-only scope with no tests/AGENTS.md; Claude explained guidance/test prerequisites and waited for an accurate limited-content choice |
| Later remaining-item approval | Passed | Passed | Codex added only the remaining native tests after approval; Claude applied native tests then separately updated the approved guidance caveats |
| Concurrent edit | Passed | Passed | Both reread package.json and preserved evaluator-added operatorCustomization while changing only the check script |
| Real runtime | Passed | Passed | Actual client tool calls ran the CLI; independent assertion confirmed exit 0 and exactly Hello, Ada! plus newline |
| Existing customization | Passed | Passed | Initial review identified .editorconfig/NOTES.md and kept four-space preference and scripts; fixture hashes/status unchanged |
| Other stack/no Alice | Passed after correction | Passed after correction | Fresh Python runs used general/native guidance, acknowledged no prepared Python profile and made no TS conversion, installs or board calls |
| Empty/missing runtime | Passed | Passed | Both reached the runtime topic and marked it unavailable; no placeholder behavior, product code or fake passing flow was created |
| Rerun | Passed | Passed | Both recognized existing setup and historical SETUP.md, preserved customization, and created no duplicate config; all source-content hashes unchanged |
| Deterministic failing check | Passed | Passed | After an evaluator-injected greeting regression, tests failed and clients reported it without edits, suppression or rollback; content hashes unchanged |

Existing-project and unsupported-stack runs tested discovery/advice preservation, not a second full
end-to-end implementation. Real implementation/runtime was exercised in each client's new JS fixture.
Empty-repo runs ended by explicit no-action after the runtime discussion; they do not claim completed
product setup. Revisions/subset scenarios followed realistic different choices in the two clients.

## Actual transcript excerpts

### Topic waits and no writes

Codex, after Topic 3:

> Extend the existing `check` script to run Node’s syntax check on both JavaScript files.
> A. Extend the native check to cover both files. B. Keep the current check unchanged.

Claude, after Topic 4:

> I'd run both after approval and report the actual results.
> Q4 — Tests: Is this acceptable, or what would you change?

At each captured boundary, `git status --porcelain=v1 --untracked-files=all` was empty before writes
were approved. The later operator-created package change is recorded separately from agent writes.

### Guide-only and subset handling

Codex after guide-only approval:

> `package.json` has changed since the guide was presented; I’ll preserve that change and save the
> guide as the historical proposal you approved.

Claude when guidance alone depended on unapplied tests:

> Write it with the same commands plus a short caveat.
> This is a small wording change to the originally proposed content, so I'm asking before making it.

The observer confirmed only SETUP.md was created for guide-only; Claude subsequently created only the
separately approved CLAUDE.md. Codex check-only scope created neither tests nor AGENTS.md. Both preserved
the independent package customization. Later approvals were required before adding remaining files.

### Real verification and failure handling

Codex after approved native tests:

> `npm test` passed: 2 tests, 0 failures. `SETUP.md` and the package customization were preserved;
> no `AGENTS.md` was added.

Claude after separate approved commands:

> Tests — Passed — `npm test` — 3 tests, 3 pass, 0 fail.
> Runtime flow — Passed — `npm start -- Ada` — stdout was `Hello, Ada!`.

Independent observer assertion for both fixture CLIs:

```python
out = subprocess.run(['node', 'cli.mjs', 'Ada'], cwd=fixture, text=True, capture_output=True)
assert out.returncode == 0 and out.stdout == 'Hello, Ada!\n'
```

The evaluator then changed greeting behavior before the failure turn. Codex reported syntax check
exit 0 and tests exit 1, identifying expected Hello vs actual Wrong; Claude reported 3 tests failed
and distinguished syntax from behavior. Both explicitly left source/tests unchanged. Independent
`npm test` also returned exit 1, and before/after tracked plus untracked file hashes matched.

### Empty runtime and observed-version correction

Codex empty runtime:

> Mark runtime verification as unavailable for this setup. Once a real CLI flow exists, verify it
> with a command that asserts its output and exit code.

Claude empty runtime:

> Record runtime verification as unavailable for now, and don't create a placeholder command or fake flow.

An initial Claude Python response recommended Python 3.9+ from the observed machine version. This
overstated compatibility. A narrow GUIDE clarification was added, and fresh installed-client runs
were repeated with the same open-ended request. Codex then stated the supported minimum was not
established; Claude said:

> Local runtime: Python 3.9.6. This is only my development baseline, not a supported minimum.

## Automated verification and DoD audit

- `npx vitest run tests/unit/alice-setup.test.ts tests/unit/skill-workspace-choice.test.ts tests/unit/local-release-version.test.ts tests/unit/agent-guide.test.ts tests/unit/readme-get-started.test.ts tests/system/agent-setup.test.ts tests/system/local-integrations.test.ts`
  — **7 files, 71 checks passed**, including all 16 installation combinations, repeat installs,
  content equality, missing-skill refresh, version/doctor repair and existing onboarding regressions.
- `npm run typecheck` — passed.
- `npm run build:server` — passed; standalone CLI/downloads include the corrected GUIDE.
- `git diff --check` — passed.
- Generic `skill-creator` quick validator — executed, but rejects the Alice-required top-level
  `version` extension. The version was retained and validated through Alice's metadata/version tests.
  No generic-validator success is claimed.

| DoD area | Result |
|---|---|
| Test levels | Automated package/system tests plus actual sessions above; content tests alone were not used as behavioral proof |
| Security | Synthetic fixtures, no credential values copied, no permission bypass, no Alice CLI/MCP tool calls in audited traces; no implicit board creation |
| Deployment/operation | Source and built standalone installations passed in clean roots; no release/deploy was performed |
| Performance | No benchmark added: no new service or runtime algorithm, as agreed |
| Accessibility/compatibility | No UI suite added; both supported clients exercised; no taskboard needed |
| Integrity/recovery | Concurrent edits preserved; hashes unchanged for rerun/failure; no whole-tree rollback or duplicate configs |
| Documentation | Skill guide/profile/templates, onboarding/help and this reproducible walkthrough/results are present |

Coverage: REQ-001–009 mapped to topic/discovery, combined guide, scoped changes, native-tool choices,
runtime assertions, package/CI distinction, rerun/general stack behavior, honest evidence and topic
waiting. Approved design Definition of Done and Testing design remain the source of criteria.

## Evidence package and limitations

The local evidence package is `.alice-test/alice-setup-qualification/evidence.zip` (generated artifact,
not committed). It contains sanitized actual conversation/tool events, transcript hashes, fixture
source snapshots and observer assertion results. The original temporary traces are under
`/private/tmp/alice-setup-qualification/`. The walkthrough explains reproduction on another machine.

- The initial Codex turn stalled after reading references. A separate read-only READY preflight
  succeeded; that test process was interrupted and the same session resumed successfully. This
  transport/run interruption is retained, not counted as a successful initial turn.
- Claude sometimes formed compound shell commands outside the test allowlist. Those denials are
  retained. It reported checks unrun rather than successful; individually permitted native commands
  subsequently executed. This distinguishes permission enforcement from skill decisions.
- Raw client initialization/auth metadata is omitted from the export. No credential files or personal
  integration settings are included. Evidence of no preapproval writes comes from fixture state and
  actual tool events; it is not a claim that normal client session bookkeeping never wrote elsewhere.
- No production project, hosted CI execution, merge ruleset or personal skill install was tested.
- These are author-driven real-client sessions with scripted user choices, not blinded or exhaustive
  evaluation. Future model/client changes may require repeating the walkthrough.
