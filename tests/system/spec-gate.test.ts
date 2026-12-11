import type * as Contract from '../../src/shared/contracts'
import type * as ClientContract from '../../src/client/client'
import type * as Spec from '../../src/shared/product-spec'
import type * as Workflow from '../../src/shared/workflows'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startApp, type RunningApp } from '../helpers/app'
import { HttpClient, agentClient, bootstrapOwner, createAgent, inviteHuman, type AgentHandle } from '../helpers/client'
import { startFakeGitLab, type FakeGitLab, type FakeMergeRequest } from '../helpers/gitlab'
import { connectMcp, type McpHandle } from '../helpers/mcp'

const V1 = '/client/v1'
type Err = { error: { code: string; message: string; details?: Record<string, unknown> } }
type Decided = { run: Workflow.WorkflowRun; decision: Workflow.WorkflowStepDecision; created: boolean }
type Linked = { snapshot: Spec.SpecSnapshot; created: boolean }

const READ_TOKEN = 'fake-read-token-0004'
const sha = (c: string) => c.repeat(40)
const MAIN = sha('a')
const SPEC_HEAD = sha('b')
const CODE_PUSH = sha('c')
const SPEC_PUSH = sha('d')

/** Spec Gate: no channel skips a review, approvals check the spec revision, and spec changes reopen the review. */
describe('spec gate', () => {
  let gitlab: FakeGitLab
  let mr: FakeMergeRequest
  let app: RunningApp
  let owner: HttpClient
  let mira: HttpClient
  let miraId: string
  let bob: HttpClient
  let writer: AgentHandle
  let dev: AgentHandle
  let writerMcp: McpHandle
  let devMcp: McpHandle
  let projectId: string
  let templateId: string

  const startRun = async (title: string) => {
    const task = (await owner.post<ClientContract.TaskResult>(`${V1}/tasks`, { title, projectId, status: 'ready', workflowTemplateId: templateId })).body.task
    return getRun(task.workflow!.runId!)
  }
  const getRun = async (id: string) => (await owner.get<{ run: Workflow.WorkflowRun }>(`${V1}/workflow-runs/${id}`)).body.run
  const step = (run: Workflow.WorkflowRun, nodeId: string) => run.steps.find((s) => s.nodeId === nodeId)!
  const decide = (who: HttpClient, runId: string, body: Record<string, unknown>) => who.post<Decided & Err>(`${V1}/workflow-runs/${runId}/steps/review/decision`, body)
  const link = (runId: string) => mira.post<Linked>(`${V1}/workflow-runs/${runId}/spec-snapshots`, { mergeRequestIid: 4 })

  beforeAll(async () => {
    mr = { title: 'Spec: wallets', sourceBranch: 'spec/wallets', targetBranch: 'main', baseSha: MAIN, headSha: SPEC_HEAD }
    gitlab = await startFakeGitLab({
      tokens: { [READ_TOKEN]: ['read_api'] },
      refs: { 'acme/checkout': { main: MAIN } },
      commits: {
        [MAIN]: { 'specs/overview.md': '# v1\n', 'src/app.ts': 'v1' },
        [SPEC_HEAD]: { 'specs/overview.md': '# v2\n', 'src/app.ts': 'v1' },
        [CODE_PUSH]: { 'specs/overview.md': '# v2\n', 'src/app.ts': 'v2' },
        [SPEC_PUSH]: { 'specs/overview.md': '# v3\n', 'src/app.ts': 'v2' },
      },
      mergeRequests: { 'acme/checkout': { 4: mr } },
    })
    app = await startApp({ env: { ALICE_GITLAB_URL: gitlab.url, ALICE_GITLAB_TOKEN_SPEC: READ_TOKEN } })
    owner = await bootstrapOwner(app)
    mira = await inviteHuman(owner, 'mira', 'Mira Analyst')
    miraId = (await mira.get<{ actor: Contract.PublicActor }>(`${V1}/auth/me`)).body.actor.id
    bob = await inviteHuman(owner, 'bob', 'Bob Builder')
    writer = await createAgent(owner, 'Spec Writer')
    dev = await createAgent(owner, 'Dev Agent')
    writerMcp = await connectMcp(app.url, writer.token)
    devMcp = await connectMcp(app.url, dev.token)
    projectId = (await owner.post<ClientContract.ProjectResult>(`${V1}/projects`, { name: 'Checkout' })).body.project.id
    await owner.put(`${V1}/projects/${projectId}/spec-binding`, { gitlabProject: 'acme/checkout', specPath: 'specs', defaultBranch: 'main', credential: 'spec', readerIds: [miraId] })
    const base = { position: { x: 0, y: 0 }, assigneeId: null, skill: null, evidence: [], approverIds: [] }
    const t = (await owner.post<{ template: Workflow.WorkflowTemplate }>(`${V1}/projects/${projectId}/workflow-templates`, { name: 'Feature delivery' })).body.template
    templateId = t.id
    await owner.put(`${V1}/workflow-templates/${templateId}/draft`, {
      baseRevision: t.draftRevision,
      graph: {
        nodes: [
          { ...base, id: 'start', kind: 'start', title: 'Start' },
          { ...base, id: 'spec', kind: 'step', title: 'Write the spec', assigneeId: writer.id },
          { ...base, id: 'review', kind: 'step', title: 'Review the spec', approverIds: [miraId] },
          { ...base, id: 'build', kind: 'step', title: 'Implement', assigneeId: dev.id },
          { ...base, id: 'end', kind: 'end', title: 'End' },
        ],
        edges: [
          { from: 'start', to: 'spec', kind: 'next' },
          { from: 'spec', to: 'review', kind: 'next' },
          { from: 'review', to: 'build', kind: 'next' },
          { from: 'build', to: 'end', kind: 'next' },
          { from: 'review', to: 'spec', kind: 'request_changes' },
        ],
      },
    })
    await owner.post(`${V1}/workflow-templates/${templateId}/publish`, { draftRevision: t.draftRevision + 1 })
  })
  afterAll(async () => {
    await writerMcp?.close()
    await devMcp?.close()
    await app?.stop()
    await gitlab?.close()
  })

  let runId: string

  const taskOf = async (id: string) => (await owner.get<{ task: Contract.Task }>(`${V1}/tasks/${id}`)).body.task

  it('moves the same task to the next step, and lets no channel finish a review directly', async () => {
    const run = await startRun('Wallet checkout')
    runId = run.id
    expect((await owner.get<Contract.ServerInfo>(`${V1}/info`)).body.capabilities).toContain('spec-gate')
    expect(await taskOf(run.task.id)).toMatchObject({ assignee: { id: writer.id }, workflow: { step: { nodeId: 'spec', index: 1, total: 3, kind: 'work' } } })
    await writerMcp.ok('update_task', { id: run.task.id, status: 'in_progress' })
    const finished = await writerMcp.ok<{ task: Contract.Task }>('complete_task', { id: run.task.id, summary: 'Spec drafted in MR !4' })
    // งานไม่ปิด แต่ task เดิมเข้าขั้นรีวิว ส่งให้คนอนุมัติ
    expect(finished.task).toMatchObject({ status: 'ready', assignee: { id: miraId }, workflow: { step: { nodeId: 'review', kind: 'review', round: 1 } } })

    const after = await getRun(runId)
    expect(after.currentNodeId).toBe('review')
    expect(step(after, 'spec').status).toBe('done')
    expect(step(after, 'review')).toMatchObject({ status: 'ready', round: 1, task: null })
    expect(step(after, 'build')).toMatchObject({ status: 'locked', task: null })
    expect((await owner.get<Contract.Page<Contract.Task>>(`${V1}/tasks?parentId=${run.task.id}`)).body.items).toEqual([])

    const viaUi = await mira.patch<Err>(`${V1}/tasks/${run.task.id}`, { status: 'done' })
    expect(viaUi.status).toBe(409)
    expect(viaUi.body.error.code).toBe('INVALID_STATE')
    expect((await writerMcp.call('complete_task', { id: run.task.id, summary: 'Looks fine' })).error?.code).toBe('INVALID_STATE')
    expect((await getRun(runId)).currentNodeId).toBe('review')
  })

  it('approves only the latest spec revision GitLab still confirms, and only once', async () => {
    expect((await decide(mira, runId, { decision: 'approve' })).body.error.code).toBe('INVALID_STATE') // ยังไม่ได้ผูก MR
    const first = (await link(runId)).body.snapshot
    expect((await decide(bob, runId, { decision: 'approve', snapshotId: first.id })).status).toBe(403)
    expect((await decide(mira, runId, { decision: 'approve', snapshotId: 'sps_stale' })).body).toMatchObject({ error: { code: 'CONFLICT', details: { latestSnapshotId: first.id } } })

    gitlab.failWith = 503
    const down = await decide(mira, runId, { decision: 'approve', snapshotId: first.id })
    expect(down.body.error.code).toBe('INVALID_STATE')
    expect(down.body.error.message).toContain('could not be verified')
    gitlab.failWith = null

    mr.headSha = SPEC_PUSH // สเปกเปลี่ยนแต่ยังไม่มีใครผูก head ใหม่
    expect((await decide(mira, runId, { decision: 'approve', snapshotId: first.id })).body.error.message).toContain('spec changed')
    mr.headSha = SPEC_HEAD
    expect(step(await getRun(runId), 'build').status).toBe('locked')

    const approved = await decide(mira, runId, { decision: 'approve', snapshotId: first.id, note: 'Matches the brief' })
    expect(approved.status).toBe(201)
    expect(approved.body.decision).toMatchObject({ nodeId: 'review', round: 1, decision: 'approved', snapshotId: first.id, headSha: SPEC_HEAD, decidedBy: { id: miraId } })
    expect(step(approved.body.run, 'review').status).toBe('done')
    expect(step(approved.body.run, 'build')).toMatchObject({ status: 'ready', blockedReason: null })
    expect(approved.body.run.task).toMatchObject({ status: 'ready', assignee: { id: dev.id } })

    const again = await decide(mira, runId, { decision: 'approve', snapshotId: first.id })
    expect(again.status).toBe(200)
    expect(again.body).toMatchObject({ created: false, decision: { id: approved.body.decision.id } })
    expect((await owner.get<Contract.Page<Contract.Task>>(`${V1}/tasks?parentId=${approved.body.run.task.id}`)).body.items).toEqual([])
    expect((await decide(mira, runId, { decision: 'request_changes' })).body.error.code).toBe('INVALID_STATE')
  })

  it('keeps the approval when only code changes; a spec change sends the task back to review and then back to the dev', async () => {
    const taskId = (await getRun(runId)).task.id
    await devMcp.ok('claim_task', { id: taskId }).catch(() => undefined)
    await devMcp.ok('update_task', { id: taskId, status: 'in_progress' })

    mr.headSha = CODE_PUSH
    expect((await link(runId)).body.created).toBe(true)
    let run = await getRun(runId)
    expect(step(run, 'review').status).toBe('done')
    expect(run.currentNodeId).toBe('build')

    mr.headSha = SPEC_PUSH
    await link(runId)
    run = await getRun(runId)
    expect(run.currentNodeId).toBe('review')
    expect(step(run, 'review')).toMatchObject({ status: 'ready', round: 2 })
    expect(step(run, 'build').status).toBe('locked')
    expect(run.task).toMatchObject({ status: 'ready', assignee: { id: miraId } })
    expect((await devMcp.call('complete_task', { id: taskId, summary: 'Implemented' })).error?.code).toBe('INVALID_STATE')
    // การอนุมัติรอบแรกยังอยู่ในประวัติ
    expect(run.decisions.map((d) => [d.round, d.decision])).toEqual([[1, 'approved']])

    const latest = (await mira.get<{ items: Spec.SpecSnapshot[] }>(`${V1}/workflow-runs/${runId}/spec-snapshots`)).body.items[0]
    const reapproved = await decide(mira, runId, { decision: 'approve', snapshotId: latest.id })
    expect(reapproved.status).toBe(201)
    // Dev คนเดิมได้งานคืน
    expect(reapproved.body.run.task).toMatchObject({ status: 'ready', assignee: { id: dev.id } })
    expect(step(reapproved.body.run, 'build')).toMatchObject({ status: 'ready', round: 2 })
    const done = await devMcp.ok<{ task: Contract.Task }>('complete_task', { id: taskId, summary: 'Implemented against the approved spec' })
    expect(done.task).toMatchObject({ status: 'done', workflow: { runStatus: 'done', step: null } })
    run = await getRun(runId)
    expect(run).toMatchObject({ status: 'done', currentNodeId: null, task: { status: 'done' } })
    expect(run.decisions.map((d) => [d.round, d.decision, d.headSha])).toEqual([
      [1, 'approved', SPEC_HEAD],
      [2, 'approved', SPEC_PUSH],
    ])
  })

  it('sends the same task back with request changes as a new round, with the reason as a comment', async () => {
    const run = await startRun('Gift cards')
    const taskId = run.task.id
    for (const round of [1, 2]) {
      await writerMcp.ok('update_task', { id: taskId, status: 'in_progress' })
      await writerMcp.ok('complete_task', { id: taskId, summary: `Draft spec ${round}` })
      const res = await decide(mira, run.id, { decision: 'request_changes', note: `Add refund rules ${round}` })
      expect(res.status).toBe(201)
      const back = res.body.run
      expect(back.currentNodeId).toBe('spec')
      expect(step(back, 'spec')).toMatchObject({ status: 'ready', round: round + 1 })
      expect(step(back, 'review')).toMatchObject({ status: 'locked' })
      // คืนให้คนเดิม
      expect(back.task).toMatchObject({ id: taskId, status: 'ready', assignee: { id: writer.id } })
    }
    const comments = (await owner.get<Contract.Page<Contract.Comment>>(`${V1}/tasks/${taskId}/comments`)).body.items.map((c) => c.body)
    expect(comments).toEqual(expect.arrayContaining([expect.stringContaining('Add refund rules 1'), expect.stringContaining('Add refund rules 2')]))
    expect((await owner.get<Contract.Page<Contract.Task>>(`${V1}/tasks?parentId=${taskId}`)).body.items).toEqual([])

    await writerMcp.ok('complete_task', { id: taskId, summary: 'Refund rules added' })
    expect(step(await getRun(run.id), 'review')).toMatchObject({ status: 'ready', round: 3 })
    const activity = (await owner.get<Contract.Page<Contract.ActivityEvent>>(`${V1}/activity?resourceType=workflow_run`)).body.items.map((e) => e.verb)
    expect(activity).toEqual(expect.arrayContaining(['workflow_step.changes_requested', 'workflow_step.approved', 'workflow_run.spec_review_required', 'workflow_run.completed']))
  })

  it('keeps the gate closed when the owner disconnects the spec mid-run, until it is connected again', async () => {
    const run = await startRun('Loyalty points')
    await writerMcp.ok('update_task', { id: run.task.id, status: 'in_progress' })
    await writerMcp.ok('complete_task', { id: run.task.id, summary: 'Draft spec' })
    expect((await owner.delete(`${V1}/projects/${projectId}/spec-binding`)).status).toBe(200)

    const closed = await decide(mira, run.id, { decision: 'approve' })
    expect(closed.status).toBe(409)
    expect(closed.body.error).toMatchObject({ code: 'INVALID_STATE', message: expect.stringContaining('no longer connected') })
    expect(step(await getRun(run.id), 'review').status).not.toBe('done')
    expect(step(await getRun(run.id), 'build').status).toBe('locked')

    await owner.put(`${V1}/projects/${projectId}/spec-binding`, { gitlabProject: 'acme/checkout', specPath: 'specs', defaultBranch: 'main', credential: 'spec', readerIds: [miraId] })
    const approved = await decide(mira, run.id, { decision: 'approve', specUnchanged: { reason: 'Points follow the existing rules' } })
    expect(approved.status).toBe(201)
    expect(approved.body.decision).toMatchObject({ headSha: MAIN, specUnchangedReason: 'Points follow the existing rules' })
  })

  it('leaves review decisions to people: agents cannot decide over HTTP and MCP offers no tool for it', async () => {
    const run = await startRun('Store credit')
    await writerMcp.ok('complete_task', { id: run.task.id, summary: 'Spec drafted' })
    const viaHttp = await agentClient(app, writer).post<Err>(`${V1}/workflow-runs/${run.id}/steps/review/decision`, { decision: 'approve' })
    expect([401, 403]).toContain(viaHttp.status)
    const tools = (await writerMcp.client.listTools()).tools.map((t) => t.name)
    expect(tools.filter((n) => /workflow|decid|decision|approve_step/.test(n))).toEqual([])
    expect((await getRun(run.id)).currentNodeId).toBe('review')
  })

  it('cancels the run with the task, refuses a stale step and lets a finished task reopen as plain work', async () => {
    const run = await startRun('Vouchers')
    expect((await owner.post<Err>(`${V1}/tasks/${run.task.id}/complete`, { expectedNodeId: 'review' })).body.error.code).toBe('CONFLICT')
    expect((await getRun(run.id)).currentNodeId).toBe('spec')
    expect((await owner.patch<ClientContract.TaskResult>(`${V1}/tasks/${run.task.id}`, { status: 'canceled' })).body.task).toMatchObject({ status: 'canceled', workflow: { runStatus: 'canceled', step: null } })
    expect((await getRun(run.id)).status).toBe('canceled')
    const reopened = (await owner.patch<ClientContract.TaskResult>(`${V1}/tasks/${run.task.id}`, { status: 'ready' })).body.task
    expect(reopened).toMatchObject({ status: 'ready', workflow: { runStatus: 'canceled' } })
    expect((await owner.patch<ClientContract.TaskResult>(`${V1}/tasks/${run.task.id}`, { status: 'done' })).body.task.status).toBe('done')
  })
})
