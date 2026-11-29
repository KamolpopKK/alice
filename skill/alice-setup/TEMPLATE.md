# alice-setup conversation and outputs

Replace example fields with evidence and the person's terms. Use the person's language in chat.
Do not save any of these outputs before final scoped approval. Omit irrelevant fields with a reason.

## One topic at a time

**Topic: <name>**

- **Current:** <what exists, evidence paths, found/run/unknown status>.
- **Recommendation:** <keep/change and why this fits the project>.
- **Impact:** <affected files/tools/commands, cost or constraints; none if keeping>.

❓ **Q<number> — <decision>**: Is this acceptable, or what would you change?

A. <recommended choice and practical effect>
B. <meaningful alternative and trade-off, when one exists>

➡️ <recommendation and reason>

Allow a custom reply. Do not invent alternatives merely to fill the template. Wait for the answer.
On a revision: summarize agreed/changed/affected topics before the next dependent question.

## Combined guide

```markdown
# Project setup guide

## Goal and inspected scope
Target repository/path, commit and relevant dirty baseline; goal and coverage limitations.

## Evidence
Paths and facts found, checks actually executed, conflicts and unknowns. No secret values.

## Topic agreements
| Topic | Current setup | Agreement | Reason/evidence | Remaining limitation |
|---|---|---|---|---|

## Proposed changes
| Item | Problem/goal | Target and proposed edit | Commands and cwd | Prerequisites | Verification and evidence |
|---|---|---|---|---|---|

Include exact file paths/sections, dependency and lockfile effects, expected check results and where
artifacts go. Show repository, personal-machine and hosting/service changes separately.
For keeping an existing config say so; do not present it as a new edit.

## Runtime flow
Entry → action → expected observable result; synthetic data/environment and proof.
If unavailable, state why and what must exist first; do not claim it passed.

## Deferred work
Major legacy cleanup or other work outside setup, with its effect on enforceable checks.

## Optional guide destination
Proposed file/Document location and complete content, only if saving is desired.
```

## Final scoped approval

After the complete guide and inventory, ask one direct question:

> Which would you like: no changes, save this guide only, apply selected listed items, or apply all
> listed items? You can revise the proposal first. Accepting the topic recommendations has not changed
> any files. Guide saving is a separate listed item; it is not included implicitly.

Use short numbered choices when useful. Resolve prerequisites for a subset explicitly. Summarize the
approved targets and operations once, then proceed; do not add a second generic approval gate.

## Result

```markdown
## Delivered
Approved scope and actual files/settings changed, or guide-only/no-action result.

## Verification
| Check/flow | Passed / Failed / Not run | Actual command and cwd | Result/evidence |
|---|---|---|---|

## Remaining
Not attempted/not approved/blocked items and reasons; smallest useful next step.
Separate old violations from new failures. Avoid whole-project readiness claims beyond the evidence.
```

If operation 2 fails after operation 1, retain that distinction. Do not describe the whole proposal as
applied, or roll back unrelated work. A guide-only choice completes that requested scope.
