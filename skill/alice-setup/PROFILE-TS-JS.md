# TypeScript / JavaScript setup profile

Read only for TS/JS source. These are adaptable examples, not a prescribed dependency set.
Inspect installed versions and current official tool documentation when compatibility is uncertain.

## Start with the existing toolchain

Read package.json, lockfiles, runtime requirements, workspace config and CI. Keep the existing package
manager; do not create a second lockfile. Inspect scripts before offering to execute them. Prefer
existing ESLint/Biome, formatter, compiler, test runner and framework integration when adequate.

The shared command interface is conceptual; do not rename established scripts just for uniformity:

| Purpose | Possible existing command | Confirm from source |
|---|---|---|
| Setup | npm ci or the locked equivalent | Package manager, install hooks, supported runtime |
| Develop | npm run dev | Cwd, services, ports, synthetic account/data |
| Static checks | npm run lint / npm run typecheck | Actual scripts and config includes/excludes |
| Logic/system tests | npm test or a named suite | Framework, environment and fixture isolation |
| Real flow | Existing E2E/API/CLI test | Assertions, running target and evidence |
| Build | npm run build | Output and any external side effects |

These commands are examples only. A project's check may intentionally use a different name.

## Rules with a reason

Choose constraints from actual boundaries and recurring defects. Examples:

- Browser code importing server modules → enforce actual module boundaries, including aliases and
  type-only imports according to the agreed rule. Test a violation and valid imports; a raw string
  restriction alone might miss resolved paths.
- Repeated invalid state combinations → improve the API/types where that removes the bad choice.
- A regression in permission or persistence → use the existing API/system seam and assert observable
  denial or saved state. Do not inspect database internals when the public interface proves it.
- Timer-based race workaround → examine ownership/lifecycle; avoid turning a local failure into a
  blanket timer or useEffect ban. Keep meaningful explanations of external constraints.

Show the specific rule, legal usage, error guidance and proposed check before adding dependencies.
For old violations, disclose the cleanup size. Do not turn on a large strictness migration, add broad
ignores or weaken an existing gate merely to finish setup.

## Types and tests

Keep TypeScript's existing project references/framework settings and type-check entrypoint. Discuss
stricter flags based on actual gaps and compatibility. For JavaScript, keep JavaScript; native checks,
JSDoc/checkJs or a typed boundary may be useful choices but are not mandatory conversion steps.

Use current unit/integration/system/E2E seams and test data. A behavior change needs an observable
assertion; do not add tests merely restating configuration wording. A focused regression should fail
for the bad behavior. Existing fixtures take precedence over a second test harness.

## Runtime and CI

Read [VERIFICATION.md](VERIFICATION.md). Browser tools fit web UIs, direct API tests fit services, and
command/output/exit assertions fit CLIs. Do not add Playwright to a CLI just to generate screenshots.

Propose CI commands matching local scripts, preserving required services/setup/build order and
artifact conventions. Treat workflow files and hosting required-check settings as distinct evidence.
Keep proof in the project/CI, never an absolute path to the author's installed skill directory.
