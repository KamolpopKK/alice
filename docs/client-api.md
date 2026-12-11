# Alice Client API v1

The Client API is the supported contract for first-party human clients: the Web dashboard, Alice Desktop
and the `alice` CLI. AI agents keep using [MCP](mcp.md). Both interfaces call the same domain services, so
validation, actor attribution, activity history and live invalidation are identical.

- Base path: `/client/v1`
- Shared schemas: `src/shared/contracts.ts`
- Typed client: `src/client` (`AliceClient` plus a transport per surface)

## Discovery and compatibility

`GET /client/v1/info` needs no credentials and returns no workspace data:

```json
{
  "product": "alice",
  "name": "Alice",
  "serverVersion": "0.2.0",
  "publicUrl": "https://alice.example.com",
  "clientApi": { "current": 1, "minimum": 1, "prefix": "/client/v1" },
  "capabilities": ["projects", "tasks", "documents", "comments", "relationships", "activity", "search", "admin", "idempotency", "events.resume", "device-auth", "client-sessions", "task-pads", "saved-views", "project-planning", "approvals", "workflow-templates", "workflow-runs", "product-spec", "spec-merge-requests", "spec-gate", "workflow-delivery", "checkout-status"],
  "events": { "retentionHours": 24, "maxReplay": 1000 }
}
```

Clients send these headers with every request:

| Header | Purpose |
|---|---|
| `Alice-Client-Api: 1` | The protocol version the client speaks. Outside `minimum..current` the server answers `426 CLIENT_INCOMPATIBLE` before running any handler. |
| `Alice-Client: alice-cli/0.2.0` | Product and version, for diagnostics only. |

`CLIENT_INCOMPATIBLE` details are `{ clientApiVersion, minimum, current, upgrade: "client" | "server" }`, so a client
can say which side needs an upgrade. Protocol versions are independent of application versions: a server upgrade
that keeps `minimum` unchanged does not require any client update.

## Authentication

| Client | Credential | CSRF |
|---|---|---|
| Web | `alice_session` HttpOnly cookie | Mutations require `x-csrf-token` from sign-in or `GET /auth/me`. A foreign `Origin` is rejected. |
| Desktop, CLI | `Authorization: Bearer <access credential>` from the device flow ([device-auth.md](device-auth.md)) | Not used. Bearer requests carry no cookies. |

Agent tokens (`alice_at_…`) are refused on the Client API with `401 UNAUTHENTICATED`. Agents use MCP.

In the browser, an approved member signs in with an emailed code or a passkey. New Owner sessions
require both. The browser handles the Owner's additional verification when linking a new device.
Native clients continue to call the same device authorization, token exchange and refresh endpoints.
A membership revocation ends active browser and native sessions and prevents pending approvals
from being exchanged.

## Resources

All routes are below `/client/v1`. Bodies and queries use the shared zod schemas.

| Area | Routes |
|---|---|
| Auth | `GET /auth/state`, `POST /auth/bootstrap`, `POST /auth/login`, `POST /auth/logout` (`{ forgetBrowser?: boolean }`), `GET /auth/me` |
| Owner sign-in (web) | `POST /auth/passkey/sign-in/verify` returns `{ actor, csrfToken }`, or `{ next: "owner-email", email }` for an Owner on a browser that is not trusted; then `POST /auth/owner/step/email/start` and `POST /auth/owner/step/email/verify { code }`. Owner only: `GET /auth/trusted-browsers`, `DELETE /auth/trusted-browsers/:id`. See [operations.md](operations.md#owner-sign-in-and-trusted-browsers) |
| Invites (owner) | `GET/POST /invites`, `POST /invites/:id/revoke`, `POST /invites/check`, `POST /invites/accept` |
| Actors and agents | `GET /actors`; owner only: `GET/POST /agents`, `POST /agents/:id/tokens`, `POST /agents/:id/deactivate`, `POST /agent-tokens/:id/rotate`, `POST /agent-tokens/:id/revoke` |
| Projects | `GET/POST /projects`, `GET/PATCH /projects/:id`, `POST /projects/:id/archive`, `POST /projects/:id/restore` |
| Approvals | `GET /approvals?status=&taskId=&for=me`, `GET /approvals/:id`, `POST /tasks/:id/approvals`, `POST /approvals/:id/approve\|reject\|cancel`; see [Approval requests](#approval-requests) |
| Project planning | `GET /projects/:id/members`, `PUT/DELETE /projects/:id/members/:actorId`, `GET/POST /projects/:id/milestones`, `PATCH/DELETE /milestones/:id`, `GET /projects/:id/progress`; see [Project planning](#project-planning) |
| Tasks | `GET/POST /tasks`, `GET/PATCH /tasks/:id`, `POST /tasks/:id/claim`, `POST /tasks/:id/archive`, `POST /tasks/:id/restore`, `GET /tasks/:id/activity` |
| Discussion | `GET/POST /tasks/:id/comments`, `POST /tasks/:id/complete`, `GET /tasks/:id/context` |
| Relationships | `GET /tasks/:id/relations`, `PUT /tasks/:id/parent`, `POST /tasks/:id/blockers`, `DELETE /tasks/:id/blockers/:blockerId` |
| Documents | `GET/POST /documents`, `GET/PATCH /documents/:id`, `POST/DELETE /documents/:id/review`, `GET/POST/DELETE /documents/:id/relations`, archive/restore, revisions, Task/Project links and activity |
| Workspace | `GET /board`, `GET /search`, `GET /activity`, `GET /events` |
| Task Pads (owner only) | See [Task Pads](#task-pads) |
| Saved views (owner only) | `GET/POST /saved-views`, `DELETE /saved-views/:id`; see [Saved views](#saved-views) |
| Workflow templates | `GET/POST /projects/:id/workflow-templates`, `GET /workflow-templates/:id`, `PUT /workflow-templates/:id/draft`, `POST /workflow-templates/:id/publish`, `GET /workflow-templates/:id/versions/:version`, `PUT /workflow-templates/:id/publishers`; see [Workflow templates](#workflow-templates) |
| Workflow runs | `GET /workflow-templates/:id/runs`, `GET /workflow-runs/:id`, `GET /tasks/:id/workflow`; see [Workflow runs](#workflow-runs) |
| Product Spec | `GET/PUT/DELETE /projects/:id/spec-binding`, `GET /projects/:id/spec/files`, `GET /projects/:id/spec/file`; see [Product Spec](#product-spec) |
| Spec Gate | `POST /workflow-runs/:id/steps/:nodeId/decision`; see [Spec Gate](#spec-gate) |
| Workflow delivery | `POST /workflow-runs/:id/merged`, `POST /workflow-runs/:id/live`; see [Verify and delivery](#verify-and-delivery) |
| Checkout status | `GET /projects/:id/spec/branch?branch=…`; see [Checkout status](#checkout-status) |
| Spec merge requests | `GET/POST /workflow-runs/:id/spec-snapshots`, `GET /workflow-runs/:id/spec-snapshots/:snapshotId/diff`, `GET …/check`; see [Spec merge requests](#spec-merge-requests) |

Lists use keyset pagination: `{ items, nextCursor }`. Pass `cursor=<nextCursor>` until it is `null`. `limit`
is between 1 and 200. Resource ids are opaque server-generated strings; client-supplied ids are never accepted.

### Document knowledge

Documents expose `tags`, `searchKeywords`, `status`, `owner`, `reviewedAt`, `reviewedBy` and
`reviewedRevision`. List/search filters accept repeatable `tag`, `status`, `ownerId` (`none` means
unassigned) and `projectId`. A text query searches title, keywords, tags, body and source URL and returns
`match: { field, value?, excerpt }`; ranking prefers title/keyword/tag matches and current documents, but
explicit non-current matches are still returned. This is lexical trigram search, not semantic search.

Review mutations require `{ expectedRevision, markCurrent? }`; delete-review requires
`{ expectedRevision }`. A stale revision is `409 CONFLICT`. Typed relations use `{ targetId, type }` with
`references | related | supersedes`; supersedes additionally requires `acknowledgeSupersedes: true` and
atomically marks the target `superseded`. Removing that relation does not restore the target's old status.
Task/Project links under `/links` remain separate, untyped relationships.

Document updates (`PATCH /documents/:id`) are last-write-wins; there is no revision precondition. The web
editor reads the latest copy before saving and asks the person whether to save over a newer version or load
it, and it sends only the fields that were changed. That narrows lost updates but cannot rule them out: a
write can still land between that check and the save.

## Errors

Every error is `{ "error": { "code", "message", "details?" } }` with a stable code from `src/shared/errors.ts`.
`src/client/errors.ts` groups the codes into recovery classes: `usage`, `auth`, `not_found`, `compatibility`,
`network` and `internal`. The CLI uses these classes as exit codes.

## Idempotency

Retryable mutations accept `Idempotency-Key: <8–128 chars of [A-Za-z0-9_.:-]>`. The server keeps the key for
24 hours by default (`ALICE_IDEMPOTENCY_RETENTION_HOURS`), scoped to the authenticated session.

- Same key, same method, same route and same body: the server returns the original status and body, with
  `Idempotent-Replayed: true`. No new activity is recorded.
- Same key with a different request: `409 IDEMPOTENCY_CONFLICT`.
- A failed request (non-2xx) is forgotten, so a retry with the same key runs again.

`AliceClient` adds a key to creates, archive/restore, comments, completion, links and blockers. It retries
those, and reads, on network failure. It never retries a mutation that has no key. `documents.create` and
`documents.link` also accept `{ idempotencyKey }`, so a caller can keep one key for one save attempt and
retry it later (the web editor does this when a save's outcome is unknown).

## Live invalidation events

`GET /client/v1/events` is a Server-Sent Events stream. It sends invalidations, never resource data:

```
id: 42
event: invalidate
data: {"position":42,"activityId":"act_…","kind":"task","id":"tsk_…","mutation":"task.updated"}
```

| Event | Meaning |
|---|---|
| `ready` | The stream is live. `data.position` is the current position. |
| `invalidate` | One affected resource. Refetch it, and any lists that contain its kind. |
| `reset` | The requested position cannot be replayed. Refetch everything shown, then continue from `data.position`. `reason` is `position_expired`, `position_ahead_of_server` (for example after a restore) or `too_many_events` (more than `maxReplay`). |
| `unauthorized` | The session was revoked or expired. The stream closes. |

Private Task Pad changes use the kinds `pad` and `pad_block`. They are delivered and replayed only to sessions of
the Pad's owner, carry `activityId: null`, and include `origin` (the client `mutationId` that caused the
change) when the writer sent one, so a client can tell its own acknowledgement from a write on another device.
Other actors never see these positions; their streams simply skip them.

Resume with `Last-Event-ID: <position>` (EventSource sends this automatically) or `?after=<position>`. The
header wins when both are present. Positions are kept for `ALICE_CLIENT_EVENT_RETENTION_HOURS` (default 24).
They live in the database, so they survive a server restart.

## Approval requests

Capability `approvals`. Before going on with a task, someone (usually an agent) can ask a person to approve
something.

- **Asking.** `POST /tasks/:id/approvals` takes `{ question, requestedOfId? }`.
  - `requestedOfId` names one active person.
  - Without it, anyone may decide.
  - Archived tasks answer `INVALID_STATE`.
- **Deciding.** `POST /approvals/:id/approve` and `POST /approvals/:id/reject` take an optional `{ note }`.
  - Only people decide.
  - The one who asked never decides.
  - A request that names a person can be decided by that person or the workspace owner.
- **Withdrawing.** `POST /approvals/:id/cancel` withdraws a pending request; only the one who asked can do this.
- **After a decision.** A decided request cannot change again (`INVALID_STATE`).
- **What waits for you.** `GET /approvals?for=me` lists the pending requests the signed-in person may decide.
  This is what Home shows under **Waiting for you**.
- **Activity.** Each step is recorded in the task's activity (`approval.requested`, `approval.approved`, …)
  under whoever took it.

## Project planning

Capability `project-planning`. These routes add planning to projects without changing access.

- **Dates.** `PATCH /projects/:id` also accepts `startDate` and `targetDate` as `YYYY-MM-DD`; `null` clears a
  date. The target cannot be before the start (`VALIDATION_ERROR`).
- **Members.** `PUT` and `DELETE /projects/:id/members/:actorId` add or remove a person or an agent. Membership
  is informational: every workspace member can still see and change every project. Both answer `{ members,
  changed }`, with `changed: false` when nothing needed to change. A deactivated account cannot be added.
- **Milestones.**
  - `POST /projects/:id/milestones` takes `{ title, dueDate? }`.
  - `PATCH /milestones/:id` takes `{ title?, dueDate?, completed? }`; `completed: false` reopens.
  - Lists come in date order, with undated milestones last.
- **Progress.** `GET /projects/:id/progress` returns `{ total, done, canceled, open }` for tasks that are not
  archived.
- **Archived projects.** Changes to the members or milestones of an archived project answer `INVALID_STATE`.

Every change is recorded in activity on the project (`project.member_added`, `project.milestone_completed`, …)
with the person or agent who made it. Agents read the plan with the MCP tool `get_project_plan` and set
dates with `update_project`.

## Workflow templates

Capability `workflow-templates`. A workflow template belongs to a project and describes the steps a piece of work
goes through. It has one editable **draft** and a list of **published versions**. A published version never
changes, so work that started on version 2 keeps version 2's rules after the template is edited or version 3 is
published. These routes exist only under `/client/v1`.

- **Graph.** `graph` is `{ nodes, edges }`.
  - A node is `{ id, kind, title, position: { x, y }, assigneeId, skill, evidence, approverIds }`.
    - `kind` is `start`, `step` or `end`.
    - `id` is chosen by the editor (1–40 letters, digits, `-` or `_`) and is unique in the graph.
    - `position` is only for the canvas.
    - `assigneeId` names the person or agent who does the step, `skill` the agent skill it uses and `evidence`
      what must be attached before it finishes (up to 10 lines).
    - `approverIds` lists the people who approve the step; empty means no approval.
  - An edge is `{ from, to, kind }`. `next` moves work forward; `request_changes` sends it back to an earlier step.
  - Up to 100 nodes and 300 edges. Saving a graph with a duplicate node id, a duplicate edge or an edge to a
    missing node answers `VALIDATION_ERROR`.
- **Creating.** `POST /projects/:id/workflow-templates` takes `{ name, description? }` and starts the draft as
  Start → Step 1 → End at draft revision 1. Archived projects answer `INVALID_STATE`.
- **Reading.** `GET /workflow-templates/:id` returns the draft graph, `draftRevision`, `issues`, `publishers`
  and `versions` (newest first). `GET /projects/:id/workflow-templates` lists summaries. Every summary has
  `hasUnpublishedChanges` (the draft differs from the latest version), `isDefault`, `hasSteps` (the latest
  version has at least one step) and `canPublish` (the signed-in person may publish it).
- **Default.** Every project has a Default workflow: new projects, and projects from before the upgrade,
  start with **Basic** (Start → End, published by the system), so their tasks behave as plain tasks.
  `PUT /projects/:id/default-workflow` takes `{ templateId }` of a published template of that project
  (`VALIDATION_ERROR` otherwise) and answers `{ project }`; `project.defaultWorkflowTemplateId` names it.
  Only the workspace owner and the template's publishers switch it (`FORBIDDEN`). Switching affects only
  tasks created afterwards.
- **Saving the draft.** `PUT /workflow-templates/:id/draft` takes `{ baseRevision, name?, description?, graph? }`.
  - `baseRevision` must be the draft revision you loaded. If someone saved in between, the answer is
    `409 CONFLICT` with `details.draftRevision`; reload before saving again.
  - A save that changes something increases the revision by one. A save that changes nothing keeps it.
  - A draft may be incomplete; `issues` says what still blocks publishing.
- **Issues.** Publishing needs a graph that:
  - has exactly one Start and one End (a workflow with no steps, Start → End, is valid);
  - follows one main path from Start to End, where each node leads to exactly one next node, nothing leads
    into Start or out of End, and the path does not loop;
  - reaches every node from Start;
  - gives each step at most one `request_changes` edge, pointing back to an earlier step;
  - names only active members as assignees, and only people as approvers.

  Each issue is `{ code, message, nodeId?, edge? }`; the codes are listed in `WORKFLOW_ISSUE_CODES` in
  `src/shared/workflows.ts`. The web app can run the same check with `workflowGraphIssues` before saving.
- **Publishing.** `POST /workflow-templates/:id/publish` takes `{ draftRevision }`, the revision the person
  reviewed.
  - The workspace owner and the people named as publishers may publish; anyone else gets `FORBIDDEN`.
  - A draft that has changed since answers `409 CONFLICT`.
  - A graph with issues answers `VALIDATION_ERROR` with `details.issues`.
  - Success answers `201 { version, created: true }`. Publishing the same revision again answers
    `200 { version, created: false }` with the version it already produced, so a retry never publishes twice.
- **Versions.** `GET /workflow-templates/:id/versions/:version` returns the published snapshot.
- **Publishers.** `PUT /workflow-templates/:id/publishers` takes `{ actorIds }` and replaces the list.
  - Owner only.
  - Only active people can be publishers; agents never publish.

Only people create, edit and publish templates. Every change is recorded in activity on the template
(`workflow_template.created`, `workflow_template.draft_saved`, `workflow_template.published`,
`workflow_template.publishers_changed`), and clients refetch on `workflow_template` events.

## Workflow runs

Capability `workflow-runs`. Every task follows one published version of a workflow template, chosen when
it is created; when that version has steps, a run moves the same task through them. These routes exist only
under `/client/v1`.

- **Binding.** `POST /tasks` takes an optional `workflowTemplateId`: a published template of the task's
  project (`VALIDATION_ERROR` otherwise). Without it the project's Default is used. The task keeps the
  latest version of that template for good; a task cannot change workflow. `task.workflow` shows
  `{ templateId, name, version, runId, runStatus, step }`, where `step` is the current step
  (`nodeId`, `title`, `index`, `total`, `kind: "work" | "review"`, `round`, `skill`, `evidence`) or `null`.
- **Starting.** Creating a task on a version with steps starts its run at once on the first step. If the
  task has no assignee, it goes to the person or agent the first step names. A version with no steps has no
  run. A task with an active run cannot move to another project (`INVALID_STATE`).
- **Finishing a step.** Setting `status: "done"` (or `POST /tasks/:id/complete`, `complete_task`) on a work
  step finishes that step: the same task enters the next step, `ready`, assigned to its last holder there or
  else to whoever the version names. After the last step the task is `done` with its run. Pass
  `expectedNodeId` to finish only that step: `CONFLICT` when the task has already moved on. A review step
  (one with approvers) is decided, never finished directly (`INVALID_STATE`).
- **Request changes and re-review.** Request changes sends the task back to the target step, to the person
  who last held it, `ready`, with the reason posted as a comment. When the spec changes after approval the
  task goes back to the review, and after the new approval returns to whoever held it.
- **Canceling.** Canceling the task cancels its run. Reopening a canceled or done task makes it plain work.
- **Pinned version.** Publishing a new version, or editing the draft, never changes a task that already
  has one; `run.graph` is that version's graph.
- **Steps.** `run.steps` lists the steps in main-path order with their `assignee`, `approvers`, `skill`,
  `evidence`, `nextNodeId` and `requestChangesTo`; steps the task has not reached are `locked`, with
  `lockedReason` naming the step they wait for. Step statuses are `locked`, `ready`, `in_progress`,
  `waiting_for_review` and `done`; `round` counts how many times the task has entered the step.
- **Reading.** `GET /workflow-runs/:id` returns one run and `GET /workflow-templates/:id/runs` the runs of a
  template, newest first. `GET /tasks/:id/workflow` answers `{ workflow: { run } }` for a task with a run
  and `{ workflow: null }` otherwise.
- **Activity.** The run records `workflow.started` on its task, `workflow_step.done` and
  `workflow_step.entered` as the task moves, and `workflow_run.completed` or `workflow_run.canceled` at
  the end. Clients refetch on `workflow_run` and `task` events.

Tasks that are not part of a run behave exactly as before. Archived tasks that belong to a run are kept by
`purge`.

## Product Spec

Capability `product-spec`. A project can show its spec, a folder in a GitLab repository, read-only. These
routes exist only under `/client/v1`. The server reads GitLab with a token named in its own configuration
(see [Operations](operations.md#product-spec-from-gitlab)); the token never reaches clients, the database,
backups or logs.

- **Connecting.** `PUT /projects/:id/spec-binding` takes `{ gitlabProject, specPath, defaultBranch,
  credential, readerIds }`. Only the workspace owner connects (`FORBIDDEN` otherwise), and the project must be
  active.
  - `credential` names a server credential, never a token. An unknown name answers `INVALID_STATE`.
  - Before saving, GitLab must confirm that the credential is read-only: its scopes must include `read_api`
    and contain only `read_api`, `read_repository`, `read_user` or `read_registry`. Anything that can write
    (for example `api` or `write_repository`) answers `FORBIDDEN` and nothing is saved.
  - The GitLab project and branch must exist (`NOT_FOUND`), and the folder must hold files on that branch
    (`VALIDATION_ERROR`). `specPath` is a relative folder without `.` or `..` segments.
  - `readerIds` lists the people and agents, besides the owner, who may read the spec. Saving again replaces
    them. `DELETE /projects/:id/spec-binding` disconnects; nothing changes on GitLab. Runs that were under
    the [Spec Gate](#spec-gate) keep it closed until the spec is connected again.
- **Who sees what.** `GET /projects/:id/spec-binding` answers `{ binding, connected, canRead, canManage,
  credentials }` for anyone in the workspace. `binding` (GitLab project, folder, branch, credential name and
  readers) is `null` for people who may not read the spec; `credentials` lists configured names for the owner
  only.
- **Reading.** Readers call `GET /projects/:id/spec/files?ref=` for the files of the folder and
  `GET /projects/:id/spec/file?path=&ref=` for one text file. `ref` is a branch, tag or commit and defaults to
  the binding's branch. Both answers carry `ref` and the `commitSha` they were read at, so a reader can cite
  the exact revision. `path` is relative to the spec folder and can never leave it (`VALIDATION_ERROR`). Files
  over 1 MB or folders over 2,000 entries answer `PAYLOAD_TOO_LARGE`; binary files answer `VALIDATION_ERROR`.
- **Permissions on every path.** The same reader check runs for the Client API and the MCP tools
  `list_spec_files` and `read_spec_file`; everyone else gets `FORBIDDEN`. Spec content is read from GitLab on
  each request and never stored, indexed into search or added to task context.
- **GitLab problems.** An unreachable GitLab, a server error or a rejected credential answers
  `UPSTREAM_UNAVAILABLE` (HTTP 502) without GitLab's response.
- **Activity.** `project.spec_connected`, `project.spec_updated` and `project.spec_disconnected` on the
  project, with the GitLab project, folder, branch, credential name and reader changes. Clients refetch on
  `project` events.

## Checkout status

Capability `checkout-status`. Alice Desktop shows the state of a person's local checkout of the spec
repository ([Desktop](desktop.md#spec-checkout-on-this-mac)). Git runs on the Mac; the server answers only
what GitLab says about one branch, read with the project's read-only credential.

`GET /projects/:id/spec/branch?branch=feature/refund` (spec readers only) →

```json
{ "branch": { "gitlabProject": "acme/checkout", "branch": "feature/refund", "headSha": "…", "mergeRequests": [
  { "iid": 4, "title": "Refund spec", "webUrl": "https://…/merge_requests/4", "draft": true, "state": "opened",
    "sourceBranch": "feature/refund", "targetBranch": "main" } ] } }
```

- `headSha` is null when GitLab has no such branch. `mergeRequests` lists open merge requests from that
  branch of the same project, newest first; merge requests from forks are left out.
- The request carries a branch name only, never a path or file. Invalid names answer `VALIDATION_ERROR`,
  non-readers `FORBIDDEN`, GitLab problems `UPSTREAM_UNAVAILABLE`.

## Spec merge requests

Capability `spec-merge-requests`. A workflow run records which spec revision it reviews by linking a merge
request of the project's spec repository. Only spec readers (see [Product Spec](#product-spec)) use these
routes; everyone else gets `FORBIDDEN`.

- **Linking.** `POST /workflow-runs/:id/spec-snapshots` takes `{ mergeRequestIid }`. The server asks GitLab
  for the merge request itself, so the project, branches and commits come from GitLab, never from the
  client.
  - The run must be active, and the merge request open (`INVALID_STATE`).
  - The merge request must come from a branch of the spec repository, not a fork, and target the spec's
    branch (`VALIDATION_ERROR`). An unknown merge request answers `NOT_FOUND`.
  - The answer is a snapshot: the merge request (IID, title, URL, draft, state, source and target branch),
    its exact `baseSha` and `headSha`, and for each spec file it changes the path (relative to the spec
    folder), the change (`added`, `modified`, `deleted`, `renamed`) and `sha256:` fingerprints of the content
    before and after. Spec content is not stored; the source stays in Git.
  - Linking the same merge request at the same head answers `200 { snapshot, created: false }`. A new head
    adds a new snapshot (`201`) and keeps the older ones as history.
- **Reading.** `GET /workflow-runs/:id/spec-snapshots` lists snapshots, newest first.
  `GET …/:snapshotId/diff` returns the spec files' diff between the snapshot's base and head, read from GitLab
  each time.
- **Checking.** `GET …/:snapshotId/check` compares the snapshot with the merge request on GitLab now:
  `current` when the head is the same or only files outside the spec folder changed, `changed` with
  `changedPaths` when a spec file differs, and `unverifiable` when GitLab cannot confirm it. `unverifiable`
  never counts as current.
- **Activity.** `workflow_run.spec_linked` on the run, with the merge request IID, base and head commits and
  the number of spec files, never their paths or content.

## Spec Gate

Capability `spec-gate`. Workflow runs move on by these rules, whichever client changes a task (the web app,
the Client API, MCP or a Task Pad):

- **Steps hand on.** Marking the task done on a work step finishes the step and moves the same task to the
  next one. Finishing the last step finishes the run and the task. Canceling the task cancels its run.
- **Reviews are decided, not completed.** A step with approvers is a review; while the task is there it is
  assigned to an approver and cannot be marked done (`INVALID_STATE`); an approver calls `POST /workflow-runs/:id/steps/:nodeId/decision` with
  `{ decision: "approve" | "request_changes", snapshotId?, note? }`. Only the step's approvers decide
  (`FORBIDDEN`), and only while the step is open.
  - **Approving with a connected spec** needs `snapshotId` to be the run's latest spec snapshot (see
    [Spec merge requests](#spec-merge-requests)); an older one answers `CONFLICT` with
    `details.latestSnapshotId`. The server checks the snapshot with GitLab first: a spec that changed since,
    or a revision GitLab cannot confirm, answers `INVALID_STATE` and the gate stays closed. Without a
    snapshot at all it answers `INVALID_STATE`.
  - **A disconnected spec keeps the gate closed.** A run started while the project had a spec, or active when
    one was connected, stays under the gate. If the owner disconnects the spec, approving its reviews answers
    `INVALID_STATE` until the spec is connected again; requesting changes still works.
  - **Requesting changes** moves the task back to the step the workflow sends work back to, for a new
    `round`, to the person who last held it, with the note posted as a comment; the steps in between lock
    again.
  - Deciding the same round again with the same decision answers `200` with the recorded decision
    (`created: false`) and opens nothing twice; a different decision for a decided round answers
    `INVALID_STATE`. Decisions are listed in `run.decisions` and never removed.
- **A changed spec goes back to review.** When a newly linked spec snapshot changes the spec files of the
  approved revision, the task moves back to that review for a new round; once approved again it returns to
  whoever held the later step. Linking a head that only changes code keeps the approval.
- **Activity.** `workflow_step.done`, `workflow_step.approved`, `workflow_step.changes_requested`,
  `workflow_run.spec_review_required` and `workflow_run.completed` on the run.

## Verify and delivery

Capability `workflow-delivery`.

- **Verify.** A review step that comes after another review step (for example Verify after Implement) is
  approved with `commitSha`: the code commit the approval rests on. GitLab must know the commit in the
  project's spec repository (`NOT_FOUND` otherwise); without it the decision answers `VALIDATION_ERROR`, and
  without a connected repository `INVALID_STATE`. The full SHA is kept as `decision.evidenceCommitSha`.
  Requesting changes on Verify sends work back to the step its request-changes edge names (usually Implement)
  as a new round.
- **Bug fixes and refactors.** A spec review can be approved with `specUnchanged: { reason }` instead of a
  merge request: the decision keeps the reason and the spec branch's current commit as `headSha`, with no
  snapshot or diff. It is refused when a merge request is already linked to the run.
- **Merged.** `POST /workflow-runs/:id/merged` takes `{ mergeRequestIid }`. GitLab must report the merge
  request as merged (`INVALID_STATE` otherwise); its merge commit is kept in `run.delivery.merged`. Recording the
  same merge request again answers `200`.
- **Live.** `POST /workflow-runs/:id/live` takes `{ note }` (where or how it is live) after Merged
  (`INVALID_STATE` before). It is recorded once in `run.delivery.live`.
- Only people record delivery; Alice never merges or deploys. Activity: `workflow_run.merged` and
  `workflow_run.live`.

The gate checks GitLab when someone approves and when a new head is linked. It does not contact GitLab when
a later step is claimed or finished; those follow the last verified state.

## Saved views

Capability `saved-views`. A saved view is one person's named Tasks view: the view (`my-work`, `board` or
`list`) and the rest of the Tasks query string (filters, search, sort). Views are private to the human who
saved them and exist only under `/client/v1`; agents cannot use them, and they never appear in activity or
search. Changes notify only the owner's own sessions (`saved_view` events).

| Route | Purpose |
|---|---|
| `GET /saved-views` | The signed-in person's views, sorted by name. |
| `POST /saved-views` | `{ name, view, query? }`. A view with the same name is replaced, so a name always means one view. |
| `DELETE /saved-views/:id` | Removes one of your views. Another person's id answers exactly like an unknown id (`404 NOT_FOUND`). |

Older servers without the capability keep saved views in the browser instead; the web app moves them to the
server the first time it connects to one that supports them.

## Task Pads

Capability `task-pads`. Pads are private capture spaces of one human. Every route resolves the owner from the
session; another human's Pad id answers exactly like an unknown id (`404 NOT_FOUND`). Pads exist only under
`/client/v1` (there is no `/api` route, MCP tool, CLI command or agent access), and Pad changes never appear in
workspace activity or workspace search.

| Route | Purpose |
|---|---|
| `GET /pads?archived=active\|archived\|all` | Pinned Pads first, then most recently updated (archived listing: newest archived first). Paginated. |
| `POST /pads` | `{ name, defaultProjectId?, defaultStatus?, defaultAssigneeId? }`. Names are non-empty, up to 200 characters and need not be unique. |
| `GET/PATCH /pads/:padId` | Read; rename, `pinned`, defaults (`null` clears). Defaults only affect tasks created later. |
| `POST /pads/:padId/archive`, `POST /pads/:padId/restore` | Archive is the normal way to retire a Pad. Archived Pads reject block edits. |
| `DELETE /pads/:padId` | Body `{ "confirm": true }`. Permanently deletes the Pad and its private blocks; referenced tasks are untouched. |
| `GET /pads/:padId/blocks` | Blocks in document order with `depth`, plus `mentions` (current title/status of mentioned tasks). Paginated (default 200). |
| `POST /pads/:padId/blocks` | `{ type: "text"\|"heading"\|"task", parentId?, afterId?, content? }`. `afterId` is the sibling to insert after; omitted = first child. |
| `PATCH /pads/:padId/blocks/:blockId` | `content` (Text/Heading), `collapsed` (Heading). |
| `POST /pads/:padId/blocks/:blockId/move` | `{ parentId?, afterId? }`. Moves the block with everything nested in it. |
| `POST /pads/:padId/blocks/:blockId/convert` | `{ type }`. |
| `DELETE /pads/:padId/blocks/:blockId` | `{ mode: "promote" }` (default) lifts children one level; `{ mode: "subtree" }` removes nested blocks too. |
| `POST /pads/:padId/blocks` with `type: "task"` | `{ title }` creates a task with the Pad defaults (otherwise Untitled, Backlog, unassigned, no priority) and its Task block in one transaction. `{ taskId }` places an existing task; if it already has a Task block anywhere, a Text block with a mention is created instead. |
| `PATCH /pads/:padId/blocks/:blockId` (Task) | `{ title?, description? }` update the authoritative task (normal `task.updated` activity). |
| `POST /pads/:padId/blocks/:blockId/complete`, `/reopen` | Done from the Pad remembers the previous status; Reopen restores it (Backlog when none is valid). |
| `POST /pads/:padId/blocks/:blockId/turn-into-description` | `{ targetTaskId }`. Appends `- <title>` to the target's description and removes the source Task block. The source task is not archived. |
| `POST /pads/:padId/blocks/bulk` | `{ titles: string[], mutationId, parentId?, afterId? }`. Blank lines are ignored; every title is validated first (`details: [{ line, message }]`); all tasks and blocks commit together or not at all. |
| `POST /pads/:padId/undo-task-capture` | `{ blockIds }`. Archives those blocks' tasks and removes the blocks atomically (Undo of capture). |
| `POST /pads/:padId/remove-completed` | Removes Task blocks whose task is Done; the tasks are unchanged. |
| `GET /pad-task-search?q=` | Active tasks by title or id prefix for `@`. `placed` tells whether a Task block exists; `placement` is filled only for the requester's own Pads. |
| `GET /pad-search?q=` | Owner-only search of Pad names, Text, Heading and Task titles. Results carry `ancestorIds` to expand collapsed sections. |
| `GET /pads/export` | The requesting human's Pads (hierarchy, segments, task references) as `alice-pad-export` v1 JSON. |

Text and Heading content is an array of segments: `{ "type": "text", "text": "…" }` and
`{ "type": "mention", "taskId": "tsk_…" }`. Mentions store the immutable task id; labels come from current task
data. Control characters are removed and Heading text is a single line.

Hierarchy rules, enforced on every write: at most four levels; a parent must be in the same Pad; no cycles; Task
blocks are leaves (nothing nests under a Task, so a Task can never sit under a Task — group tasks under a Heading
or Text instead). Violations answer `409 INVALID_RELATIONSHIP` or `409 RELATIONSHIP_CYCLE`.

Task blocks reference one authoritative task (a task has at most one Task block across all Pads). Converting a
Task block to Text or Heading keeps its visible title and leaves the task untouched; converting Text or Heading to
Task creates a new task with the Pad defaults. Task changes made from a Pad record ordinary task activity with
`data.source = "task_pad"` and `data.padId`; private Text and Heading content never appears in activity.

Pad mutations accept an optional `mutationId` (8–128 characters of `[A-Za-z0-9_.:-]`). The first accepted result
is stored for the owner for at least seven days; an identical retry returns it unchanged and a different request
with the same id answers `409 IDEMPOTENCY_CONFLICT`. Concurrent edits of one block are last-write-wins in server
arrival order; each block carries `revision` and `lastMutationId`.

## Rate limits

Client API requests are limited per session, or per address when anonymous, by `ALICE_CLIENT_RATE_LIMIT`
(default 1200 per minute). This is separate from the password limit (`ALICE_AUTH_RATE_LIMIT`), the device
authorization limit and the MCP limit (`ALICE_MCP_RATE_LIMIT`).

## Compatibility and deprecation policy

| Component | Versioned by | Compatibility rule |
|---|---|---|
| Server | Release (`0.2.0`) | Serves Client API `minimum..current` and MCP contract v1 |
| Web | Ships inside the server | Always matches its server |
| Desktop, CLI | Their own release | Speak one Client API version. They work with any server whose range includes it. |
| MCP adapter, Agent skill | Their own release | Need MCP contract v1 |

- **Additive changes** (new routes, fields, capabilities, error codes) ship within `v1` at any time.
  Clients ignore what they do not know. `tests/fixtures/client-v1-contract.json` freezes the fields
  released v1 clients rely on, and `tests/system/client-compat.test.ts` fails if any is removed or renamed.
- **Breaking changes** need `/client/v2`. A server then serves `v1` and `v2` side by side. It raises
  `minimum` to 2 no earlier than **two minor releases** after shipping `v2`, and announces the date in the
  changelog. Until then, old clients keep working. Clients that are too old or too new get
  `426 CLIENT_INCOMPATIBLE` with `upgrade: "client" | "server"`.
- **Diagnostics.** `alice version` prints the CLI, Client API, server, Desktop, adapter and skill
  versions. `alice-server version` prints the server, Client API range, MCP contract and schema.
  `alice-mcp-stdio --version` prints the adapter and its MCP contract. Desktop shows its own version on the
  server screen and the server's version under **Test**. None of these print credentials.

## Compatibility window for `/api`

The legacy internal routes under `/api/*` and the `/api/events` stream still serve the same handlers.
Every response carries:

```
Deprecation: true
Link: </client/v1/<same path>>; rel="successor-version"
Alice-Removal: 0.4.0
```

First-party clients no longer use `/api`: the Web moved in 0.2.0, and Desktop and the CLI never used it.
**`/api` will be removed in Alice 0.4.0.** New integrations must use `/client/v1` (humans) or MCP
(agents).

## Project knowledge capability

`project-knowledge` adds topic/member CRUD, project context and document content/outline/preview/
backlink/topic reads without changing Client API v1. New routes are Client API only. See the
[exact route/MCP mapping and concurrency rules](project-knowledge.md#contracts-and-concurrency).
Discovery adds `knowledgeProjectId`, `topicId`, `curatedOnly` while existing filters remain AND filters.
Context limit is1..20/default10; content maxChars100..100000/default20000; preview cap2000.
Topic/member writes require mutationId and existing-topic expectedRevision; replay is actor/workspace
scoped. Older clients ignore the added capability; older servers keep ordinary Documents/search.
