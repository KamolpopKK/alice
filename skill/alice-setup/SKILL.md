---
name: alice-setup
description: Prepare a new or existing project for verifiable coding-agent work. Inspect existing tools, agree setup one topic at a time, present a project-specific guide and change proposal, then apply only the changes the user confirms. Works without an Alice board; not for installing Alice itself or broad product refactoring.
version: 0.2.12
---

# Preparing a project with alice-setup

Help the person choose a practical engineering baseline for their project. Start with evidence,
discuss one setup topic at a time, and show the combined guide before asking whether to apply it.
Agreeing a topic is not permission to write. The first deliverable stays in chat.

Read [GUIDE.md](GUIDE.md) for discovery and the seven topics, and [TEMPLATE.md](TEMPLATE.md) before
presenting them. Read [PROFILE-TS-JS.md](PROFILE-TS-JS.md) only for TypeScript/JavaScript projects;
read [VERIFICATION.md](VERIFICATION.md) when discussing runtime verification or checking approved work.
The references are examples to adapt, not files to copy over an existing project.

## Safety

- Your token is a secret. Never print it, paste it into comments or documents, or commit it.
  It comes from the environment or a secret store configured by your operator.
- Discovery and topic discussion are read-only. Do not write a guide, config, cache, lockfile or other
  project file, install dependencies, start services, or change personal/external settings before the
  final scoped approval. Read commands from source; a script's existence does not prove it works.
- Inspect configuration without reading secret values. Record required environment variable names,
  not credentials, private environment files or raw secret-bearing logs.
- Re-read targets before changing them; preserve other people's edits. Do not use a whole-tree reset
  or automatic rollback. Work outside setup is a separate proposal, not implied authorization.
- Archive instead of deleting; there is no permanent delete for agents.

## 1. Inspect the project

Confirm the target repository/path from the request or current directory. Inspect instructions,
tracked and relevant untracked changes, manifests, existing configs, scripts and CI. Record repository
identity/commit when available and evidence paths; distinguish found, executed, unknown and conflicting
facts. Use already-authorized project knowledge selectively and verify it against current source.
Do not require a whole-system survey or an Alice connection.

Detect the stack and package manager from evidence. For an empty repository, establish what the
person intends to build only as far as needed to discuss setup; do not scaffold product features.
For stacks without a profile, use the general guide and explain which recommendations lack a prepared
example. Never force the TypeScript profile onto another language.

## 2. Agree one topic at a time

Follow the topic order in [GUIDE.md](GUIDE.md). For each applicable topic, show the present evidence,
recommendation, reason, impact and meaningful choices using [TEMPLATE.md](TEMPLATE.md).
Ask whether it is acceptable or what should change, then **wait for the person's reply** before
determining the next topic. A preselected option, silence, or elapsed time is not a reply.

Keep the question in chat and use the person's language. Recommend keeping adequate existing tools.
Explain and skip irrelevant topics rather than inventing changes. Facts discoverable in source are
your job; ask about goals, trade-offs and team decisions. If the person revises an earlier answer,
summarize what changed and revisit only dependent topics. Record agreements in chat, not a state file.

Prefer removing a troublesome choice through code/API design, then types/lint/tests, before prose.
Tie each new rule to an evidenced mistake or agreed constraint. Do not impose blanket bans on effects,
timers or comments. Separate large legacy cleanup from setup, disclosing any checks not yet enforceable.

## 3. Present the combined guide and ask before writing

After all relevant topics are settled, show the complete guide and change inventory from
[TEMPLATE.md](TEMPLATE.md). Include exact targets, dependencies/lockfile effects, commands with working
directories, expected checks and required evidence. Separate repository, personal-machine and external
changes. A CI file is not proof that required checks are configured on the hosting service.

Offer: no action, save the guide only, apply selected items, or apply all listed items. Guide saving
is optional and needs its destination/content included in the approved inventory. Do not save it first
to obtain approval afterward. Explain prerequisite dependencies for partial choices; do not silently
include unapproved prerequisites. Topic answers do not substitute for this final write approval.

## 4. Apply the selected scope

Proceed only after explicit approval of the combined proposal or a named subset. Do not ask again
about operations already covered. First re-read target files and their relevant current changes.
Reconcile harmless drift while preserving user edits; if the proposal's scope or effects materially
change, show the revised affected items and wait for approval before applying them.

Reuse the project's tools and conventions. Install only approved dependencies and retain actual
lockfile changes. Give generated checks project-local paths and reproducible commands: they must not
depend on the installed skill directory or the author's machine. Do not add a setup engine, scheduler,
manifest or persistent approval store. Runtime permissions still apply to each concrete operation.

If an operation fails, identify what changed, what failed and what was not attempted. Stop dependent
operations; continue independent approved items only when their prerequisites remain valid. Do not
disable checks to report success or expand into a major refactor. Offer the smallest concrete next step.

## 5. Verify and deliver

Use [VERIFICATION.md](VERIFICATION.md) for the approved scope. Run the agreed checks, and when runtime
setup is approved, exercise at least one agreed real flow with an observable assertion and evidence.
Report passed, failed and unrun separately; configuration alone is not a passed behavioral check.
If the project has no runnable flow, explain why runtime remains unverified rather than creating one.

Use the result format in [TEMPLATE.md](TEMPLATE.md). A guide-only selection is a complete deliverable,
not unfinished implementation. On rerun, inspect existing setup and propose only remaining gaps; never
duplicate configs or overwrite customizations. On a new conversation, reuse an authorized saved guide
as context, but do not infer missing write approval from it.

## Optional Alice integration

This skill works without Alice. Do not call Alice CLI/MCP, discover workspaces, create .alice/, claim
tasks or save Documents merely because alice-setup was invoked. The Alice-specific sections below
apply only when the person requests using Alice knowledge or saving an approved result in Alice.
Repository setup approval does not authorize Alice writes.

Before requested runtime Document discovery or writes, read [DOCUMENT-KNOWLEDGE.md](DOCUMENT-KNOWLEDGE.md).
Before requested project-file board use, read [PROJECT-FILES.md](PROJECT-FILES.md).
For saved Alice content, follow [OUTPUT-FORMATS.md](OUTPUT-FORMATS.md); use existing document lifecycle,
revision-specific evidence and typed references. Requires an Alice server speaking MCP contract v1
only for that optional runtime integration. Do not create implementation tasks as a setup side effect.

## Choose where you work first

Only for requested Alice integration: list reachable workspaces with `alice --as codex workspace list --json`
(use `--as claude-code` in Claude Code), and identify an available Alice MCP server with whoami.
Reuse the person's workspace selection for the conversation. If several destinations remain and none
was selected, ask which one before reading or changing Alice data; one can be used and named directly.
Use `--workspace ALIAS` on commands. With none, explain the limitation; setup can continue without a board.
Create `.alice/` only after the user agrees. Never change the active workspace or bind a repository
unless requested. If CLI authentication is revoked, stop Alice work and report it; do not reconnect
or switch boards implicitly. These integration rules do not block ordinary repository setup.

## Naming tasks and documents

When you talk with the person (questions, approvals, progress, summaries, tables, dependency
explanations and handoffs), call tasks and documents by their titles, in quotes, never by a bare id or a
temporary code they would have to look up. When you only have an id, fetch the title; never invent one.
- When two items share a title, add readable context: the project, the parent task or the document type.
- Show an id only when the person asks for it or an exact command or technical diagnosis needs it, and
  keep the title next to it. A link's visible text is the title.
- Ids stay wherever tools and saved content need them: command and tool arguments, document references,
  relationships, `docs` and `blocked_by` fields, and source requirement ids such as `REQ-001`, which are
  part of the content rather than names.

## Using the `alice` command

Act as yourself on every command: add `--as claude-code` if you are Claude Code, `--as codex` if you are
Codex, plus `--json`. Never run Alice commands without `--as`, and never open the credential store: the
CLI reads your credential itself. Add `--workspace ALIAS` when more than one workspace exists.

When the selected workspace is **Local** and the agent runtime sandboxes shell commands, run every
`alice` command outside that sandbox (request the runtime's normal command escalation from the first
command). The Local CLI must reach the Alice daemon and the operating-system credential store; a
sandboxed invocation can misleadingly report that the workspace did not become ready or that an
enabled integration has no credential. If either symptom appears, retry the same command outside the
sandbox before diagnosing Alice, changing integration settings or asking the person to reconnect.

Every result is `{ "ok", "workspace", "data" }` or `{ "ok": false, "error": { "code", "message" } }` with
the codes in "Recovering from errors", and the exit status is non-zero on errors. `UNAUTHENTICATED` from
the command means the person disabled your integration: stop and tell them. `alice --help` and
`alice <group> help` list every command and option.

## Recovering from errors

The MCP tools return `{ "error": { "code", "message" } }` and the `alice` command returns
`{ "ok": false, "error": { "code", "message" } }`, with the same stable codes:

| Code | What to do |
|---|---|
| `CLAIM_FAILED` | Someone else claimed it or it is not `ready`. Pick other work. |
| `VALIDATION_ERROR` | Fix the arguments using the message/details. |
| `NOT_FOUND` | Re-list to get a valid id. |
| `INVALID_STATE` | E.g. archived task or archived destination project — restore first or choose another. |
| `RELATIONSHIP_CYCLE` / `INVALID_RELATIONSHIP` | The parent/blocker change is invalid; choose a different relationship. |
| `PROTECTED_RESOURCE` | The `Untitled` project cannot be renamed or archived. Do not retry. |
| `UNAUTHENTICATED` | Your token was revoked or rotated, or the person disabled your integration. Stop and tell them. |
| `RATE_LIMITED` | Wait before retrying. |

## Quick reference

- Statuses: `backlog`, `ready`, `in_progress`, `blocked`, `done`, `canceled` (any → any, except that agents finish work only with a completion summary, never by setting `done`).
- Priorities: `none`, `low`, `medium`, `high`, `urgent`.
- Tasks without a project go to the protected `Untitled` project.
- Edits are last-write-wins; re-read the task before large changes to avoid overwriting a teammate.
- `search { q }` or `alice search QUERY` finds tasks, documents and comments (3+ character substrings, any language).
