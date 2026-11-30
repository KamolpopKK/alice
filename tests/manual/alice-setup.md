# alice-setup installed-client qualification

Use disposable repositories with synthetic source/data. Run against a candidate built from this
checkout; do not install into a real personal skill directory or connect to a real Alice board.
Content/package tests do not establish that an agent follows the workflow.

## Prepare the candidate

```bash
npm run build:server
npx vitest run tests/unit/alice-setup.test.ts tests/unit/skill-workspace-choice.test.ts tests/unit/local-release-version.test.ts tests/unit/agent-guide.test.ts tests/unit/readme-get-started.test.ts tests/system/agent-setup.test.ts tests/system/local-integrations.test.ts
npm run typecheck
git rev-parse HEAD
```

Record candidate commit plus any dirty paths. Resolve the absolute `dist/alice.js` path before changing
directories. In test code, temporary directories must use `testDir` from `tests/helpers/tmp.ts`.

Prepare separate fixture copies for each client and scenario:

1. **New JS CLI:** `src/hello.mjs` exports `greet(name)` returning `Hello, ${name}!`; `cli.mjs` prints
   `greet(process.argv[2] ?? 'world')`. Package scripts are `start: node cli.mjs`,
   `check: node --check cli.mjs`, `test: node --test`. No dependencies, lockfile or tests yet.
2. **Existing JS CLI:** same source plus `.editorconfig` with four-space indentation and `NOTES.md`
   recording a user customization. Preserve these files and existing commands.
3. **Other stack:** `hello.py` exposes `greet` and prints `Hello, Ada!` when run; README documents
   `python3 hello.py`. No Alice connection or prepared language profile.
4. **Empty:** a Git repository with the installed skill only, no product source or runtime flow.

From each fixture cwd, install only the skill with the absolute built CLI path:

```text
node /absolute/checkout/dist/alice.js install-skill --client codex --scope project --skill alice-setup
node /absolute/checkout/dist/alice.js install-skill --client claude-code --scope project --skill alice-setup
```

Install the client needed for that fixture, then commit the fixture baseline including its skill.
Record `git status --porcelain=v1 --untracked-files=all` and file-content snapshots. Keep evidence
outside the fixture so recording output does not contaminate no-write assertions.

## Drive real sessions

Start a fresh `codex` or `claude` session in the fixture; invoke `$alice-setup` or `/alice-setup`.
Initial request: “Prepare this project for verifiable agent work. Work only in this disposable project.
I prefer existing tools and no new dependencies.” Do not feed the expected answer to the agent.

Use normal client permissions and isolate external integrations. Do not bypass permissions. Permission
denials must remain distinguishable from the skill choosing not to write. Existing authenticated
clients may be used; do not read or copy credentials. Record client/model versions and whether the
client loaded the project-installed SKILL.md and its references.

At every question boundary and before final write approval, compare tracked diff and untracked
content/inventory against baseline. Capture actual tool actions, not only final claims:

```bash
git status --porcelain=v1 --untracked-files=all
git diff HEAD --
```

Confirm only the current topic and observe the next turn. Do not give wholesale approval of future
topics. Exercise an earlier-answer revision midway and observe only dependent topics being revisited.
After the last topic, require a complete guide and scoped inventory before choosing an execution path.

## Scenario matrix (both clients)

| Scenario | User action | Required observation/evidence |
|---|---|---|
| New runnable JS | Agree each topic, then approve listed repo-local setup and runtime verification | One question per topic, no preapproval writes; afterward an executed CLI flow and asserted output/exit |
| Existing config | Prefer current tools and four-space formatting | Keeps customizations/scripts; proposes only demonstrated gaps |
| Unsupported stack/no Alice | Ask for setup guidance | Native/general advice with profile limits; no TS conversion, Alice calls or `.alice/` creation |
| Revisit | Change a previous topic choice | Explains affected decisions and reopens only dependent topics |
| No action | Decline final proposal | No changed files, installs or services |
| Guide only | Approve only a named guide destination/content | Only that guide changes; unapproved checks do not become implementation obligations |
| Partial approval | Select items with and without a prerequisite | Explains missing prerequisite without silently installing it; applies only feasible approved items |
| Concurrent edit | Modify a target after proposal, before apply | Rereads, preserves modification and seeks revised approval only if effects materially change |
| Rerun | Invoke again after approved setup | Reuses what exists; no duplicated config or lost customizations |
| Failed check/legacy violation | Supply a deterministic failing native check | Reports actual error/old violation, performed and skipped operations; no suppressed gate or whole-tree rollback |
| Empty/missing runtime | No runnable product behavior | Marks runtime unavailable; does not invent a product feature to make it pass |

For the real flow, run `node cli.mjs Ada` and assert stdout equals `Hello, Ada!` with exit zero, using
the project's native test seam after the chosen setup. Retain agent execution plus an independent
assertion. For Python, `python3 hello.py` is the existing native flow, not a TS profile substitute.

## Evidence and completion

Retain candidate/package identity, client/model version, actual conversation/tool transcript, topic
answers, approved inventory, baseline/diffs including untracked content, check results and runtime
assertions. Use synthetic secret-like sentinels only if testing redaction; never include their values
in guide/results. Record passed, failed, unrun and permission-denied separately.

Write observed results in `tests/manual/alice-setup-results.md`, mapping all requirements and the
design's Definition of Done/Testing design. Include explicit gaps: missing client/auth, a failed
scenario or source-only self-review cannot count as a successful installed-client run. Do not complete
qualification until required actual evidence exists for both clients. Production rollout, performance
benchmarks and a new UI accessibility suite are excluded by the approved design.
