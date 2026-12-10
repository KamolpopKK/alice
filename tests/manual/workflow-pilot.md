# Visual Workflow + Product Spec pilot — verification procedure and on/pause guide

- Type: Verification procedure and operator guide.
- Scope: one project going from BA to QA with a workflow run, a GitLab sandbox repository, the Web
  dashboard in Chrome and Alice Desktop on macOS.
- Source: "Alice Visual Workflow + Product Spec · Planning Reference" (D-1) § Decisions and § Conventions;
  task "ทดสอบครบวงจรและเตรียมเปิด pilot".
- Status: **procedure only.** Nothing below has been run as part of writing it. Record each run under
  `.alice-test/workflow-pilot/<date>/` with the machine, macOS and Chrome versions, the commit the server
  and Desktop were built from, and pass, fail or not run for every numbered check.

Use a GitLab **sandbox** project and synthetic tasks only. Never point the pilot server at a production
repository, never give Alice a token with write scopes and never paste a token into a task, document,
comment, log or chat.

## Automated checks

```sh
npm run lint
npm run typecheck
npm test
npm run build
npm run test:e2e
npm run test:desktop
```

These cover the workflow builder, runs, the spec gate, verify and delivery, export and the Desktop Git
core against fakes. They do not prove a real GitLab instance, a real network or a person's keyboard use.

## 1. Pilot server

Product Spec works only on a Remote server (Local workspaces have no GitLab settings).

1. Create a GitLab **personal or project access token** on the sandbox project with only `read_api`
   (add `read_repository` only if your GitLab requires it for file reads).
2. Start the server from a build with its own data folder, outside any real workspace:

   ```sh
   npm run build
   set -a; . ~/.alice-pilot/server.env; set +a   # chmod 600; never commit
   node dist/alice-server.js serve
   ```

   `server.env` holds `ALICE_DATA_DIR`, `ALICE_HOST=127.0.0.1`, `ALICE_PORT`, `ALICE_PUBLIC_URL`,
   `ALICE_GITLAB_URL` (origin only) and `ALICE_GITLAB_TOKEN_SPEC`. With Docker Compose, put the last
   two in `.env` instead.
3. `curl -s localhost:<port>/readyz` answers `200`. `/client/v1/info` lists the capabilities
   `workflow-templates`, `workflow-runs`, `product-spec`, `spec-merge-requests`, `spec-gate`,
   `workflow-delivery` and `checkout-status`.
4. Create the Owner from the bootstrap token file in the data folder, then invite at least one more
   person (the approver) and one agent.

If the GitLab host is on a private network, keep the VPN connected: without it every spec read waits
about 10 seconds and answers 502, and approvals stay closed (check 6.4).

## 2. Project set-up (Owner)

1. Create the project. **Spec → Connect spec**: GitLab project path, spec folder, default branch,
   **Read with** `spec`, and the people who may read it. The file tree and a file render.
2. **Workflows → New workflow template**. Build: Start → Write the spec → Review the spec (approver:
   the invited person; request changes → Write the spec) → Implement (evidence `Commit SHA`) → Verify
   (approver; request changes → Implement) → End. **Save**, then **Publish**; the badge shows
   **Published version 1**.
3. Optional: name extra publishers. Only the Owner and named publishers can publish.

## 3. End-to-end run (BA → QA)

| # | Who | Do | Expected |
|---|---|---|---|
| 3.1 | BA | New task in the project → **Workflow → Follow a workflow → Start workflow** | One task per step is created; Write the spec is ready, later steps locked with "Waiting for …". |
| 3.2 | BA | Change the spec on a new branch in the sandbox and open a **Draft** MR (Web on GitLab, or Desktop check 4) | MR exists on GitLab. |
| 3.3 | BA | Run page → **Spec review → Merge request number → Link merge request** | The spec diff from GitLab appears; only spec-folder files are listed. |
| 3.4 | BA | Mark the Write the spec task **Done** | Run moves to Review the spec. |
| 3.5 | Anyone not an approver | Try to finish Review the spec from its task | Refused: a review finishes only through an approver's decision. |
| 3.6 | Agent (MCP) | Try to approve | Refused: only people approve workflow steps. |
| 3.7 | Approver | **Your decision → Request changes** with a note | Run returns to Write the spec, round 2; Review is locked again. |
| 3.8 | BA | Push a new commit to the MR, **Link merge request** again, mark Done | A newer revision is shown as latest. |
| 3.9 | Approver | Approve | Approved against the latest MR head; Implement opens. |
| 3.10 | BA | Push another spec commit to the MR after approval | Review opens again and later steps wait, keeping their work, until it is approved again. |
| 3.11 | Dev | Implement, push code to the sandbox, mark Implement Done | Run moves to Verify. |
| 3.12 | QA | Approve Verify with no SHA, then a SHA that does not exist | Both refused (needs a commit; GitLab does not know it). |
| 3.13 | QA | Approve Verify with the real code commit SHA | Approved; the decision shows the commit. |
| 3.14 | QA / Owner | Merge the MR on GitLab, then **Merged merge request number** | Merged is recorded only after GitLab confirms the MR is merged. |
| 3.15 | Owner | **Where it is live** | Live is recorded with the person who confirmed it; the run and the main task are done. |

A bug fix variant: at 3.3 link nothing; at Review fill **Spec needs no change because…** and approve.
The decision records the default branch head and the reason.

## 4. Alice Desktop (macOS)

Add the pilot server as a Remote profile, open the project's **Spec** tab and bind a local clone of the
sandbox repository.

1. Edit a spec file → the panel shows "not committed" with the file.
2. **Review and commit**: pick only that file, write a message → one commit with only that file; other
   staged changes stay staged; nothing is pushed.
3. Edit a file again after opening the review, then commit → refused as changed; the list reloads.
4. **Publish for review**: a new branch needs a title and description and opens a Draft MR; the panel
   then shows "in an open merge request". Publishing again reuses the MR without changing its text.
5. Disconnect from the network during publish → no merge, no force push; the panel says what could not
   be checked.

## 5. Keyboard (Chrome and Desktop)

With the keyboard only: create and publish a template (the **Steps in order** list, not the canvas),
start a run, link an MR, approve and request changes, record Merged and Live. Every control is
reachable with Tab, has a visible focus ring and a name a screen reader announces.

## 6. Security

1. `alice-server export` → `workspace.json` holds the binding's credential **name** only; search it,
   the server log and the browser's network log for the token: no match.
2. A member who is not a spec reader opens the Spec tab and the run's Spec review → the spec is not
   shown.
3. A member who is not the Owner or a named publisher cannot publish a template.
4. Stop the VPN (or point `ALICE_GITLAB_URL` at an unreachable host) and approve a review → refused
   with "The gate stays closed until GitLab confirms the revision".
5. Revoke the token on GitLab → spec reads fail with a clear message; nothing is approved.
6. Disconnect the spec while a run waits at Review the spec, then approve → refused with "Product Spec is
   no longer connected"; connect it again and approve → passes.

## 7. Recovery

1. Restart the server in the middle of a run → the run, steps, decisions and snapshots are unchanged.
2. `alice-server backup` then `restore` into a fresh data folder → the same runs and decisions; export
   (format v4) includes templates, versions, publishers, runs, steps, decisions, spec snapshots, spec
   links and readers.
3. Close Desktop during **Review and commit** → no partial commit.

## 8. Timings (no SLA)

Record, with the network (VPN or office), for five tries each: open the Spec tab file tree, open one
file, link an MR, approve a review, approve Verify with a SHA. Report the median and the slowest.

## Turning the pilot on and pausing it, per project

**On:** do sections 1–2 for one project only; tell the pilot group which project and template to use.
Other projects are untouched until they connect a spec and publish a template.

**Pause** (keeps every gate closed):

1. Tell the pilot group to start no new runs on the template. There is no switch that hides a
   published template; the Owner can rename it, e.g. `[PAUSED] Delivery`, so the picker shows it.
2. Leave runs in progress where they are: they wait for people, and approvals still check GitLab.
3. Disconnecting the spec also pauses approvals: runs that were under the spec gate cannot be approved
   until the spec is connected again (requesting changes still works). Connecting it again resumes them.
4. To stop reading GitLab altogether, revoke the token on GitLab or remove `ALICE_GITLAB_TOKEN_SPEC`
   and restart. Reads and approvals then fail closed.

**Resume:** rename the template back and tell the group. Nothing else to undo.

## Known gaps to decide before a wider pilot

- No per-template or per-project pause switch; pausing relies on people (step 1 above).
- A run cannot be canceled from the UI.
