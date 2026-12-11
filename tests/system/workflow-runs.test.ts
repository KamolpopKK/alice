import type * as Contract from '../../src/shared/contracts'
import type * as ClientContract from '../../src/client/client'
import type * as Workflow from '../../src/shared/workflows'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startApp, type RunningApp } from '../helpers/app'
import { HttpClient, bootstrapOwner, createAgent, inviteHuman, type AgentHandle } from '../helpers/client'
import { connectMcp, type McpHandle } from '../helpers/mcp'

const V1 = '/client/v1'
type Err = { error: { code: string; message: string } }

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

  it('binds new tasks to the project Default and refuses templates that cannot be followed', async () => {
    expect((await owner.get<Contract.ServerInfo>(`${V1}/info`)).body.capabilities).toContain('workflow-runs')
    const plain = await newTask('Plain by default')
    expect(plain.workflow).toMatchObject({ name: 'Basic', version: 1, runId: null, runStatus: null, step: null })
    expect((await owner.get<{ workflow: null }>(`${V1}/tasks/${plain.id}/workflow`)).body.workflow).toBeNull()
    // ยังไม่ publish หรือเป็นของโปรเจกต์อื่น → VALIDATION_ERROR
    const early = await owner.post<Err>(`${V1}/tasks`, { title: 'Too early', projectId, workflowTemplateId: templateId })
    expect(early.status).toBe(400)
    expect(early.body.error.code).toBe('VALIDATION_ERROR')
    const elsewhere = await owner.post<Err>(`${V1}/tasks`, { title: 'Other project', workflowTemplateId: templateId })
    expect(elsewhere.body.error.code).toBe('VALIDATION_ERROR')
  })

  it('starts the run when a task is created on a workflow with steps, on its latest version', async () => {
    await publish('Write the spec')
    const created = await mira.post<ClientContract.TaskResult>(`${V1}/tasks`, { title: 'Guest checkout', projectId, status: 'ready', workflowTemplateId: templateId })
    expect(created.status).toBe(201)
    const feature = created.body.task
    expect(feature.workflow).toMatchObject({
      templateId,
      name: 'Feature delivery',
      version: 1,
      runStatus: 'active',
      step: { nodeId: 'spec', title: 'Write the spec', index: 1, total: 3, kind: 'work', round: 1, skill: 'alice-spec', evidence: ['Spec diff on the MR'] },
    })
    const run = (await owner.get<{ run: Workflow.WorkflowRun }>(`${V1}/workflow-runs/${feature.workflow!.runId}`)).body.run
    expect(run).toMatchObject({ status: 'active', template: { name: 'Feature delivery' }, version: { version: 1 }, task: { id: feature.id }, currentNodeId: 'spec', startedBy: { id: miraId } })
    expect(run.steps.map((s) => [s.nodeId, s.status])).toEqual([
      ['spec', 'ready'],
      ['review', 'locked'],
      ['build', 'locked'],
    ])
    const [spec, review, build] = run.steps
    expect(spec).toMatchObject({ round: 1, assignee: { id: miraId }, skill: 'alice-spec', evidence: ['Spec diff on the MR'], nextNodeId: 'review', lockedReason: null })
    expect(review).toMatchObject({ approvers: [{ id: miraId }], requestChangesTo: 'spec', lockedReason: 'Waiting for “Write the spec” to finish' })
    expect(build).toMatchObject({ assignee: { id: agent.id, kind: 'agent' }, evidence: ['Commit SHA'], lockedReason: 'Waiting for “Review the spec” to finish' })
    expect((await owner.get<{ workflow: Workflow.TaskWorkflow }>(`${V1}/tasks/${feature.id}/workflow`)).body.workflow).toMatchObject({ run: { id: run.id } })

    const activity = (await owner.get<Contract.Page<Contract.ActivityEvent>>(`${V1}/tasks/${feature.id}/activity`)).body.items
    expect(activity.map((e) => [e.verb, e.actor?.displayName])).toContainEqual(['workflow.started', 'Mira Analyst'])
    expect(activity.find((e) => e.verb === 'task.created')?.data).toMatchObject({ workflow: { templateId, version: 1 } })
  })

  it('keeps a task on the version it was created with after the template is republished', async () => {
    const first = await newTask('Saved cards', { workflowTemplateId: templateId })
    expect(first.workflow?.version).toBe(1)
    expect(await publish('Write and agree the spec')).toBe(2)

    const after = (await owner.get<{ task: Contract.Task }>(`${V1}/tasks/${first.id}`)).body.task
    expect(after.workflow).toMatchObject({ version: 1, step: { title: 'Write the spec' } })
    const second = await newTask('Gift cards', { workflowTemplateId: templateId })
    expect(second.workflow).toMatchObject({ version: 2, step: { title: 'Write and agree the spec' } })
    expect((await owner.get<{ items: Workflow.WorkflowRun[] }>(`${V1}/workflow-templates/${templateId}/runs`)).body.items.map((r) => r.task.title)).toEqual(
      expect.arrayContaining(['Guest checkout', 'Saved cards', 'Gift cards']),
    )
  })

  it('never changes a task’s workflow, has no start endpoint, and keeps a running task in its project', async () => {
    const feature = await newTask('Fixed workflow', { workflowTemplateId: templateId })
    expect((await owner.post<Err>(`${V1}/workflow-templates/${templateId}/runs`, { taskId: feature.id })).status).toBe(404)
    expect((await owner.patch<Err>(`${V1}/tasks/${feature.id}`, { workflowTemplateId: templateId })).body.error.code).toBe('VALIDATION_ERROR')
    const other = (await owner.post<ClientContract.ProjectResult>(`${V1}/projects`, { name: 'Elsewhere' })).body.project
    const moved = await owner.patch<Err>(`${V1}/tasks/${feature.id}`, { projectId: other.id })
    expect(moved.body.error.code).toBe('INVALID_STATE')
    // งานที่ไม่มี run ย้ายได้ และยังผูก workflow เดิม
    const plain = await newTask('Movable')
    const after = (await owner.patch<ClientContract.TaskResult>(`${V1}/tasks/${plain.id}`, { projectId: other.id })).body.task
    expect(after.project.id).toBe(other.id)
    expect(after.workflow?.templateId).toBe(plain.workflow?.templateId)

    // สลับ Default แล้ว task ใหม่ใช้ตัวใหม่ ส่วน task เดิมไม่เปลี่ยน
    await owner.put(`${V1}/projects/${projectId}/default-workflow`, { templateId })
    const next = await newTask('Default now has steps')
    expect(next.workflow).toMatchObject({ templateId, runStatus: 'active' })
    expect((await owner.get<{ task: Contract.Task }>(`${V1}/tasks/${feature.id}`)).body.task.workflow?.templateId).toBe(templateId)
    const basicTask = (await owner.get<Contract.Page<Contract.Task>>(`${V1}/tasks?projectId=${projectId}`)).body.items.find((t) => t.title === 'Plain by default')!
    expect(basicTask.workflow?.name).toBe('Basic')
    const basicId = (await owner.get<{ items: Workflow.WorkflowTemplateSummary[] }>(`${V1}/projects/${projectId}/workflow-templates`)).body.items.find((t) => t.name === 'Basic')!.id
    await owner.put(`${V1}/projects/${projectId}/default-workflow`, { templateId: basicId })
  })

  it('lets an agent pick a workflow, see its current step and finish steps over MCP', async () => {
    const listed = await mcp.ok<{ items: Workflow.WorkflowChoice[] }>('list_workflows', { projectId })
    expect(listed.items[0]).toMatchObject({ name: 'Basic', isDefault: true, steps: [] })
    expect(listed.items.find((w) => w.id === templateId)).toMatchObject({
      isDefault: false,
      version: 2,
      steps: [
        { nodeId: 'spec', kind: 'work', skill: 'alice-spec' },
        { nodeId: 'review', kind: 'review' },
        { nodeId: 'build', kind: 'work' },
      ],
    })
    expect((await mcp.client.listTools()).tools.find((t) => t.name === 'list_workflows')!.annotations?.readOnlyHint).toBe(true)

    // ไม่ระบุ workflow → Default, ระบุ → ตัวที่เลือก
    const plain = await mcp.ok<{ task: Contract.Task }>('create_task', { title: 'Agent plain', projectId })
    expect(plain.task.workflow).toMatchObject({ name: 'Basic', step: null })
    const chosen = await mcp.ok<{ task: Contract.Task }>('create_task', { title: 'Agent feature', projectId, workflowTemplateId: templateId })
    expect(chosen.task.workflow).toMatchObject({ templateId, runStatus: 'active', step: { nodeId: 'spec', index: 1, total: 3 } })

    const context = await mcp.ok<{ task: Contract.Task }>('get_task_context', { id: chosen.task.id })
    expect(context.task.workflow).toMatchObject({
      runId: expect.stringMatching(/^wfr_/),
      step: { title: 'Write and agree the spec', kind: 'work', skill: 'alice-spec', evidence: ['Spec diff on the MR'] },
    })
    // complete_task จบขั้น ไม่ได้ปิดงาน และรีวิวต้องให้คนตัดสิน
    const next = await mcp.ok<{ task: Contract.Task }>('complete_task', { id: chosen.task.id, summary: 'Spec ready', expectedNodeId: 'spec' })
    expect(next.task).toMatchObject({ status: 'ready', assignee: { id: miraId }, workflow: { step: { nodeId: 'review', kind: 'review' } } })
    expect((await mcp.call('complete_task', { id: chosen.task.id, summary: 'Approve it myself' })).error?.code).toBe('INVALID_STATE')
  })

  it('leaves tasks outside a run working exactly as before', async () => {
    const plain = await newTask('Plain work')
    const claimed = await mcp.ok<{ task: Contract.Task }>('claim_task', { id: plain.id })
    expect(claimed.task).toMatchObject({ status: 'in_progress', assignee: { id: agent.id } })
    const done = await mcp.ok<{ task: Contract.Task }>('complete_task', { id: plain.id, summary: 'Finished outside any workflow' })
    expect(done.task.status).toBe('done')
  })
})
