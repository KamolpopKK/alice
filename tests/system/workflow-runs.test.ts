import type * as Contract from '../../src/shared/contracts'
import type * as ClientContract from '../../src/client/client'
import type * as Workflow from '../../src/shared/workflows'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startApp, type RunningApp } from '../helpers/app'
import { HttpClient, agentClient, bootstrapOwner, createAgent, inviteHuman, type AgentHandle } from '../helpers/client'
import { connectMcp, type McpHandle } from '../helpers/mcp'

const V1 = '/client/v1'
type Err = { error: { code: string; message: string } }
type RunResult = { run: Workflow.WorkflowRun; created: boolean }

/** Workflow runs: a run pins the published version it started on, and opens only its first step. */
describe('workflow runs', () => {
  let app: RunningApp
  let owner: HttpClient
  let mira: HttpClient
  let miraId: string
  let agent: AgentHandle
  let mcp: McpHandle
  let projectId: string
  let templateId: string

  const base = { position: { x: 0, y: 0 }, assigneeId: null, skill: null, evidence: [], approverIds: [] }
  function graph(specTitle: string): Workflow.WorkflowGraph {
    return {
      nodes: [
        { ...base, id: 'start', kind: 'start', title: 'Start' },
        { ...base, id: 'spec', kind: 'step', title: specTitle, assigneeId: miraId, skill: 'alice-spec', evidence: ['Spec diff on the MR'] },
        { ...base, id: 'review', kind: 'step', title: 'Review the spec', approverIds: [miraId] },
        { ...base, id: 'build', kind: 'step', title: 'Implement', assigneeId: agent.id, evidence: ['Commit SHA'] },
        { ...base, id: 'end', kind: 'end', title: 'End' },
      ],
      edges: [
        { from: 'start', to: 'spec', kind: 'next' },
        { from: 'spec', to: 'review', kind: 'next' },
        { from: 'review', to: 'build', kind: 'next' },
        { from: 'build', to: 'end', kind: 'next' },
        { from: 'review', to: 'spec', kind: 'request_changes' },
      ],
    }
  }
  async function publish(specTitle: string): Promise<number> {
    const t = (await owner.get<{ template: Workflow.WorkflowTemplate }>(`${V1}/workflow-templates/${templateId}`)).body.template
    await owner.put(`${V1}/workflow-templates/${templateId}/draft`, { baseRevision: t.draftRevision, graph: graph(specTitle) })
    const res = await owner.post<{ version: Workflow.WorkflowVersion }>(`${V1}/workflow-templates/${templateId}/publish`, { draftRevision: t.draftRevision + 1 })
    return res.body.version.version
  }
  const newTask = async (title: string, extra: Record<string, unknown> = {}) =>
    (await owner.post<ClientContract.TaskResult>(`${V1}/tasks`, { title, projectId, status: 'ready', ...extra })).body.task

  beforeAll(async () => {
    app = await startApp()
    owner = await bootstrapOwner(app)
    mira = await inviteHuman(owner, 'mira', 'Mira Analyst')
    miraId = (await mira.get<{ actor: Contract.PublicActor }>(`${V1}/auth/me`)).body.actor.id
    agent = await createAgent(owner, 'Build Agent')
    mcp = await connectMcp(app.url, agent.token)
    projectId = (await owner.post<ClientContract.ProjectResult>(`${V1}/projects`, { name: 'Checkout' })).body.project.id
    templateId = (await owner.post<{ template: Workflow.WorkflowTemplate }>(`${V1}/projects/${projectId}/workflow-templates`, { name: 'Feature delivery' })).body.template.id
  })
  afterAll(async () => {
    await mcp?.close()
    await app?.stop()
  })

  it('needs a published version, and advertises the capability', async () => {
    expect((await owner.get<Contract.ServerInfo>(`${V1}/info`)).body.capabilities).toContain('workflow-runs')
    const feature = await newTask('Too early')
    const res = await owner.post<Err>(`${V1}/workflow-templates/${templateId}/runs`, { taskId: feature.id })
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('INVALID_STATE')
  })

  it('starts on the latest version, opens only the first step and shows who and what each step waits for', async () => {
    await publish('Write the spec')
    const feature = await newTask('Guest checkout')
    const started = await mira.post<RunResult>(`${V1}/workflow-templates/${templateId}/runs`, { taskId: feature.id })
    expect(started.status).toBe(201)
    const run = started.body.run
    expect(run).toMatchObject({ status: 'active', template: { name: 'Feature delivery' }, version: { version: 1 }, task: { id: feature.id }, currentNodeId: 'spec', startedBy: { id: miraId } })
    expect(run.steps.map((s) => [s.nodeId, s.status])).toEqual([
      ['spec', 'ready'],
      ['review', 'locked'],
      ['build', 'locked'],
    ])
    const [spec, review, build] = run.steps
    expect(spec).toMatchObject({ round: 1, assignee: { id: miraId }, skill: 'alice-spec', evidence: ['Spec diff on the MR'], nextNodeId: 'review', lockedReason: null })
    expect(spec.task).toMatchObject({ title: 'Write the spec', status: 'ready', assignee: { id: miraId } })
    expect(review).toMatchObject({ task: null, approvers: [{ id: miraId }], requestChangesTo: 'spec', lockedReason: 'Waiting for “Write the spec” to finish' })
    expect(build).toMatchObject({ task: null, assignee: { id: agent.id, kind: 'agent' }, evidence: ['Commit SHA'], lockedReason: 'Waiting for “Review the spec” to finish' })

    // task ของขั้นแรกเป็น subtask ของงาน และบอกว่าต้องแนบหลักฐานอะไร
    const stepTask = (await owner.get<{ task: Contract.Task }>(`${V1}/tasks/${spec.task!.id}`)).body.task
    expect(stepTask).toMatchObject({ parentId: feature.id, project: { id: projectId } })
    expect(stepTask.description).toContain('Spec diff on the MR')

    // ทั้งงานและ task ของขั้นหา run เดียวกันได้
    expect((await owner.get<{ workflow: Workflow.TaskWorkflow }>(`${V1}/tasks/${feature.id}/workflow`)).body.workflow).toMatchObject({ role: 'feature', nodeId: null, run: { id: run.id } })
    expect((await owner.get<{ workflow: Workflow.TaskWorkflow }>(`${V1}/tasks/${spec.task!.id}/workflow`)).body.workflow).toMatchObject({ role: 'step', nodeId: 'spec', run: { id: run.id } })
    expect((await owner.get<{ workflow: null }>(`${V1}/tasks/${(await newTask('Plain task')).id}/workflow`)).body.workflow).toBeNull()

    const activity = (await owner.get<Contract.Page<Contract.ActivityEvent>>(`${V1}/tasks/${feature.id}/activity`)).body.items
    expect(activity.map((e) => [e.verb, e.actor?.displayName])).toContainEqual(['workflow.started', 'Mira Analyst'])
  })

  it('keeps a run on the version it started with after the template is republished', async () => {
    const first = await newTask('Saved cards')
    const pinned = (await owner.post<RunResult>(`${V1}/workflow-templates/${templateId}/runs`, { taskId: first.id })).body.run
    expect(pinned.version.version).toBe(1)
    expect(await publish('Write and agree the spec')).toBe(2)

    const after = (await owner.get<{ run: Workflow.WorkflowRun }>(`${V1}/workflow-runs/${pinned.id}`)).body.run
    expect(after.version.version).toBe(1)
    expect(after.steps[0].title).toBe('Write the spec')
    expect(after.graph).toEqual(pinned.graph)

    const second = await newTask('Gift cards')
    expect((await owner.post<RunResult>(`${V1}/workflow-templates/${templateId}/runs`, { taskId: second.id })).body.run).toMatchObject({ version: { version: 2 }, steps: [{ title: 'Write and agree the spec' }, {}, {}] })
    // เลือก version เก่าเองได้
    const third = await newTask('Wallets')
    expect((await owner.post<RunResult>(`${V1}/workflow-templates/${templateId}/runs`, { taskId: third.id, version: 1 })).body.run.version.version).toBe(1)
    expect((await owner.get<{ items: Workflow.WorkflowRun[] }>(`${V1}/workflow-templates/${templateId}/runs`)).body.items.map((r) => r.task.title)).toEqual(
      expect.arrayContaining(['Guest checkout', 'Saved cards', 'Gift cards', 'Wallets']),
    )
  })

  it('never opens a step twice, and refuses tasks that cannot start', async () => {
    const feature = await newTask('Retry safe')
    const first = await owner.post<RunResult>(`${V1}/workflow-templates/${templateId}/runs`, { taskId: feature.id })
    const retry = await owner.post<RunResult>(`${V1}/workflow-templates/${templateId}/runs`, { taskId: feature.id })
    expect(retry.status).toBe(200)
    expect(retry.body).toMatchObject({ created: false, run: { id: first.body.run.id } })
    const children = (await owner.get<Contract.Page<Contract.Task>>(`${V1}/tasks?parentId=${feature.id}`)).body.items
    expect(children).toHaveLength(1)

    // ใช้ version อื่นกับงานที่มี run แล้ว หรือใช้ task ของขั้นเป็นงานใหม่ ไม่ได้
    expect((await owner.post<Err>(`${V1}/workflow-templates/${templateId}/runs`, { taskId: feature.id, version: 1 })).body.error.code).toBe('INVALID_STATE')
    expect((await owner.post<Err>(`${V1}/workflow-templates/${templateId}/runs`, { taskId: children[0].id })).body.error.code).toBe('INVALID_STATE')

    const done = await newTask('Already done')
    await owner.patch(`${V1}/tasks/${done.id}`, { status: 'done' })
    expect((await owner.post<Err>(`${V1}/workflow-templates/${templateId}/runs`, { taskId: done.id })).body.error.code).toBe('INVALID_STATE')
    const elsewhere = (await owner.post<ClientContract.TaskResult>(`${V1}/tasks`, { title: 'Other project' })).body.task
    expect((await owner.post<Err>(`${V1}/workflow-templates/${templateId}/runs`, { taskId: elsewhere.id })).body.error.code).toBe('VALIDATION_ERROR')
    expect((await owner.post<Err>(`${V1}/workflow-templates/${templateId}/runs`, { taskId: feature.id, version: 9 })).status).toBe(404)
    expect([401, 403]).toContain((await agentClient(app, agent).post<Err>(`${V1}/workflow-templates/${templateId}/runs`, { taskId: done.id })).status)
  })

  it('leaves tasks outside a run working exactly as before', async () => {
    const plain = await newTask('Plain work')
    const claimed = await mcp.ok<{ task: Contract.Task }>('claim_task', { id: plain.id })
    expect(claimed.task).toMatchObject({ status: 'in_progress', assignee: { id: agent.id } })
    const done = await mcp.ok<{ task: Contract.Task }>('complete_task', { id: plain.id, summary: 'Finished outside any workflow' })
    expect(done.task.status).toBe('done')
  })
})
