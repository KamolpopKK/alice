# Setup discovery and topics

Use this guide to prepare advice, not to authorize edits. The entrypoint defines the approval gates.

## Discovery evidence

- Read project instructions and manifests first. Identify languages, runtimes, package managers and
  lockfiles; resolve contradictory signals before recommending a replacement.
- Inspect existing formatter/linter/type/test/build commands, CI and development entrypoints. Follow
  only source needed for boundaries and representative flows. Record commands as found, not passed.
- Record the inspected commit and relevant staged, unstaged and untracked state when Git is available.
  Without Git, identify the source paths and limitation. Do not infer freshness from timestamps alone.
- Inspect examples/schema for required environment names, never private credential values.
- Existing docs are context, not proof. Surface source/document conflicts and reuse sufficient tools.
- A locally observed runtime version is a development baseline, not a minimum supported version or
  compatibility guarantee. A minimum needs an explicit project decision or compatibility evidence;
  label unverified candidates as proposals, never infer support from the current machine alone.

## Topic order

Present one applicable topic, wait, then continue. For adequate existing setup, recommend keeping it.
Explain skipped topics. These are decision areas, not seven mandatory new files.

| Topic | Inspect | Agreement to seek | Effect on later topics |
|---|---|---|---|
| 1. Prepare and run | Runtime, manifests, lockfiles, services, seed/fixture conventions, scripts | Reproducible setup/run commands and required environment names | Available checks and runtime verification |
| 2. Code boundaries | Modules, imports, shared APIs and demonstrated recurring mistakes | Boundaries/constraints worth enforcing and legacy cleanup excluded | Lint, types and regression coverage |
| 3. Static checks | Existing formatter, linter, compiler/types and exceptions | Keep or add focused checks; agreed handling of old violations | Local/CI commands and agent guidance |
| 4. Tests | Existing unit/integration/system/E2E seams and fixtures | Which behavior needs protection and how to run relevant suites | Runtime flow and CI cost |
| 5. Runtime verification | Product entrypoints, synthetic data, available browser/API/CLI controls | One important flow, assertion, environment and evidence | CI artifacts and handoff instructions |
| 6. CI and merge | Workflows, check names, artifact retention and accessible hosting settings | Checks to run and separate required-check configuration | Final change inventory and external steps |
| 7. Agent guidance | Existing project instructions, reusable verification procedure | Short commands/conventions and where agreed guidance belongs | Final guide and optional persistence |

For a precise existing rule, redesign the API if it cheaply removes the mistake; otherwise use the
existing type/lint/test seam that can enforce it. Explain why a new tool is needed before proposing
one. A risk may justify a rule, but label it as inference rather than a repeated observed defect.

## New, existing and unsupported projects

- **New with runnable source:** use the smallest baseline needed for the actual application. Avoid
  speculative frameworks and dependencies. Identify which commands could be run after approval.
- **Empty:** ask for the intended stack/product kind only when source cannot answer. Propose setup
  for the agreed intent, but mark runtime verification unavailable until product behavior exists.
- **Existing:** keep established commands/configs and user customizations. Do not treat common patterns
  as binding team policy. Separate old failures from regressions introduced by setup.
- **Unsupported profile:** use the project's native tools and the seven decision areas. State that no
  prepared profile exists; do not invent tested compatibility or convert the stack.

## Keep approval practical

For each topic use [TEMPLATE.md](TEMPLATE.md). Do not batch all topic questions into one turn or ask
the user to choose facts you can inspect. When an answer changes, revisit only affected decisions.

During final inventory, a dependency installed for an approved check includes its declared lockfile
impact. A prerequisite not listed/approved cannot be pulled into a partial selection. Explain the
smallest feasible selection and wait for the person's choice.

Large refactors, new application features, formal proofs and fleets of agents are not default setup.
Record why they might matter and the residual limitation, without silently adding them to this work.
