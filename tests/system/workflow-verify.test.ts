import type * as Contract from '../../src/shared/contracts'
import type * as ClientContract from '../../src/client/client'
import type * as Workflow from '../../src/shared/workflows'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startApp, type RunningApp } from '../helpers/app'
import { HttpClient, agentClient, bootstrapOwner, createAgent, inviteHuman, type AgentHandle } from '../helpers/client'
import { startFakeGitLab, type FakeGitLab, type FakeMergeRequest } from '../helpers/gitlab'
import { connectMcp, type McpHandle } from '../helpers/mcp'

const V1 = '/client/v1'
type Err = { error: { code: string; message: string } }
type Decided = { run: Workflow.WorkflowRun; decision: Workflow.WorkflowStepDecision; created: boolean }
type Delivered = { run: Workflow.WorkflowRun; created: boolean }

const READ_TOKEN = 'fake-read-token-0005'
const sha = (c: string) => c.repeat(40)
const MAIN = sha('a')
const SPEC_HEAD = sha('b')
const CODE = sha('c')
const MERGE = sha('e')

/** Verify and delivery: approvals rest on a real code commit, Merged is confirmed by GitLab, Live by a person. */
describe('workflow verify and delivery', () => {
  let gitlab: FakeGitLab
  let mr: FakeMergeRequest
  let app: RunningApp
  let owner: HttpClient
  let mira: HttpClient
  let miraId: string
  let dev: AgentHandle
  let devMcp: McpHandle
  let projectId: string
  let templateId: string

  const startRun = async (title: string) => {
    const task = (await owner.post<ClientContract.TaskResult>(`${V1}/tasks`, { title, projectId, status: 'ready' })).body.task
    return (await owner.post<{ run: Workflow.WorkflowRun }>(`${V1}/workflow-templates/${templateId}/runs`, { taskId: task.id })).body.run
  }
  const getRun = async (id: string) => (await owner.get<{ run: Workflow.WorkflowRun }>(`${V1}/workflow-runs/${id}`)).body.run
  const step = (run: Workflow.WorkflowRun, nodeId: string) => run.steps.find((s) => s.nodeId === nodeId)!
  const decide = (runId: string, nodeId: string, body: Record<string, unknown>) => mira.post<Decided & Err>(`${V1}/workflow-runs/${runId}/steps/${nodeId}/decision`, body)
  const finish = async (runId: string, nodeId: string, who: 'owner' | 'dev') => {
    const id = step(await getRun(runId), nodeId).task!.id
    if (who === 'dev') {
      await devMcp.ok('update_task', { id, status: 'in_progress' })
      await devMcp.ok('complete_task', { id, summary: `Done: ${nodeId}` })
    } else await owner.patch(`${V1}/tasks/${id}`, { status: 'done' })
  }

  beforeAll(async () => {
    mr = { title: 'Wallets', sourceBranch: 'feature/wallets', targetBranch: 'main', baseSha: MAIN, headSha: SPEC_HEAD }
    gitlab = await startFakeGitLab({
      tokens: { [READ_TOKEN]: ['read_api'] },
      refs: { 'acme/checkout': { main: MAIN } },
      commits: {
        [MAIN]: { 'specs/overview.md': '# v1\n', 'src/app.ts': 'v1' },
        [SPEC_HEAD]: { 'specs/overview.md': '# v2\n', 'src/app.ts': 'v1' },
        [CODE]: { 'specs/overview.md': '# v2\n', 'src/app.ts': 'v2' },
        [MERGE]: { 'specs/overview.md': '# v2\n', 'src/app.ts': 'v2' },
      },
      mergeRequests: { 'acme/checkout': { 8: mr } },
    })
    app = await startApp({ env: { ALICE_GITLAB_URL: gitlab.url, ALICE_GITLAB_TOKEN_SPEC: READ_TOKEN } })
    owner = await bootstrapOwner(app)
    mira = await inviteHuman(owner, 'mira', 'Mira Analyst')
    miraId = (await mira.get<{ actor: Contract.PublicActor }>(`${V1}/auth/me`)).body.actor.id
    dev = await createAgent(owner, 'Dev Agent')
    devMcp = await connectMcp(app.url, dev.token)
    projectId = (await owner.post<ClientContract.ProjectResult>(`${V1}/projects`, { name: 'Checkout' })).body.project.id
    await owner.put(`${V1}/projects/${projectId}/spec-binding`, { gitlabProject: 'acme/checkout', specPath: 'specs', defaultBranch: 'main', credential: 'spec', readerIds: [miraId] })
    const base = { position: { x: 0, y: 0 }, assigneeId: null, skill: null, evidence: [], approverIds: [] }
    const t = (await owner.post<{ template: Workflow.WorkflowTemplate }>(`${V1}/projects/${projectId}/workflow-templates`, { name: 'Delivery' })).body.template
    templateId = t.id
    await owner.put(`${V1}/workflow-templates/${templateId}/draft`, {
      baseRevision: t.draftRevision,
      graph: {
        nodes: [
          { ...base, id: 'start', kind: 'start', title: 'Start' },
          { ...base, id: 'spec', kind: 'step', title: 'Write the spec' },
          { ...base, id: 'review', kind: 'step', title: 'Review the spec', approverIds: [miraId] },
          { ...base, id: 'build', kind: 'step', title: 'Implement', assigneeId: dev.id, evidence: ['Commit SHA'] },
          { ...base, id: 'verify', kind: 'step', title: 'Verify', approverIds: [miraId] },
          { ...base, id: 'end', kind: 'end', title: 'End' },
        ],
        edges: [
          { from: 'start', to: 'spec', kind: 'next' },
          { from: 'spec', to: 'review', kind: 'next' },
          { from: 'review', to: 'build', kind: 'next' },
          { from: 'build', to: 'verify', kind: 'next' },
          { from: 'verify', to: 'end', kind: 'next' },
          { from: 'review', to: 'spec', kind: 'request_changes' },
          { from: 'verify', to: 'build', kind: 'request_changes' },
        ],
      },
    })
    await owner.post(`${V1}/workflow-templates/${templateId}/publish`, { draftRevision: t.draftRevision + 1 })
  })
  afterAll(async () => {
    await devMcp?.close()
    await app?.stop()
    await gitlab?.close()
  })

  it('approves a bug fix against the spec as it is, with a reason and no diff', async () => {
    const run = await startRun('Fix rounding')
    await finish(run.id, 'spec', 'owner')
    const res = await decide(run.id, 'review', { decision: 'approve', specUnchanged: { reason: 'Rounding bug; the rules already say two decimals' } })
    expect(res.status).toBe(201)
    expect(res.body.decision).toMatchObject({ snapshotId: null, headSha: MAIN, specUnchangedReason: 'Rounding bug; the rules already say two decimals' })
    expect(step(res.body.run, 'build').status).toBe('ready')

    // Verify ต้องมี commit จริง และส่งกลับ Implement ได้
    await finish(run.id, 'build', 'dev')
    expect((await decide(run.id, 'verify', { decision: 'approve' })).body.error.code).toBe('VALIDATION_ERROR')
    expect((await decide(run.id, 'verify', { decision: 'approve', commitSha: sha('9') })).body.error.code).toBe('NOT_FOUND')
    const back = await decide(run.id, 'verify', { decision: 'request_changes', note: 'Negative totals still round up' })
    expect(back.body.run.currentNodeId).toBe('build')
    expect(step(back.body.run, 'build')).toMatchObject({ status: 'ready', round: 2 })
    expect(step(back.body.run, 'verify')).toMatchObject({ status: 'locked' })

    await finish(run.id, 'build', 'dev')
    const verified = await decide(run.id, 'verify', { decision: 'approve', commitSha: CODE })
    expect(verified.status).toBe(201)
    expect(verified.body.decision).toMatchObject({ nodeId: 'verify', round: 2, evidenceCommitSha: CODE })
    expect(verified.body.run).toMatchObject({ status: 'done', task: { status: 'done' }, delivery: { merged: null, live: null } })
  })

  it('needs the linked revision when a merge request exists, and tracks Merged apart from Live', async () => {
    const run = await startRun('Wallets')
    await finish(run.id, 'spec', 'owner')
    const snap = (await mira.post<{ snapshot: { id: string } }>(`${V1}/workflow-runs/${run.id}/spec-snapshots`, { mergeRequestIid: 8 })).body.snapshot
    expect((await decide(run.id, 'review', { decision: 'approve', specUnchanged: { reason: 'No change' } })).body.error.code).toBe('INVALID_STATE')
    expect((await decide(run.id, 'review', { decision: 'approve', snapshotId: snap.id })).status).toBe(201)
    await finish(run.id, 'build', 'dev')
    mr.headSha = CODE
    expect((await decide(run.id, 'verify', { decision: 'approve', snapshotId: snap.id, commitSha: CODE })).status).toBe(201)

    const url = (what: string) => `${V1}/workflow-runs/${run.id}/${what}`
    expect((await owner.post<Err>(url('live'), { note: 'Production' })).body.error.code).toBe('INVALID_STATE')
    expect((await owner.post<Err>(url('merged'), { mergeRequestIid: 8 })).body.error.message).toContain('not merged')
    expect([401, 403]).toContain((await agentClient(app, dev).post<Err>(url('merged'), { mergeRequestIid: 8 })).status)

    mr.state = 'merged'
    mr.mergeCommitSha = MERGE
    const merged = await owner.post<Delivered>(url('merged'), { mergeRequestIid: 8 })
    expect(merged.status).toBe(201)
    expect(merged.body.run.delivery).toMatchObject({ merged: { mergeRequestIid: 8, mergeCommitSha: MERGE }, live: null })
    expect((await owner.post<Delivered>(url('merged'), { mergeRequestIid: 8 })).status).toBe(200)
    const live = await owner.post<Delivered>(url('live'), { note: 'Released in 2026.12 to production' })
    expect(live.body.run.delivery.live).toMatchObject({ note: 'Released in 2026.12 to production' })
    expect((await owner.get<Contract.Page<Contract.ActivityEvent>>(`${V1}/activity?resourceType=workflow_run`)).body.items.map((e) => e.verb)).toEqual(
      expect.arrayContaining(['workflow_run.merged', 'workflow_run.live']),
    )
  })
})
