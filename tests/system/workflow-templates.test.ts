import type * as Contract from '../../src/shared/contracts'
import type * as ClientContract from '../../src/client/client'
import type * as Workflow from '../../src/shared/workflows'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startApp, type RunningApp } from '../helpers/app'
import { HttpClient, agentClient, bootstrapOwner, createAgent, inviteHuman, type AgentHandle } from '../helpers/client'
import { openClientEvents } from '../helpers/sse'

const V1 = '/client/v1'
type Err = { error: { code: string; message: string; details?: { issues?: Workflow.WorkflowGraphIssue[]; draftRevision?: number } } }
type TemplateResult = { template: Workflow.WorkflowTemplate }
type PublishResult = { version: Workflow.WorkflowVersion; created: boolean }

const step = (id: string, title: string, x: number, extra: Partial<Workflow.WorkflowNode> = {}): Workflow.WorkflowNode => ({
  id,
  kind: 'step',
  title,
  position: { x, y: 0 },
  assigneeId: null,
  skill: null,
  evidence: [],
  approverIds: [],
  ...extra,
})

/** Workflow templates: drafts are edited freely, published versions never change, and only allowed people publish. */
describe('workflow templates', () => {
  let app: RunningApp
  let owner: HttpClient
  let mira: HttpClient
  let noah: HttpClient
  let miraId: string
  let noahId: string
  let agent: AgentHandle
  let projectId: string

  beforeAll(async () => {
    app = await startApp()
    owner = await bootstrapOwner(app)
    mira = await inviteHuman(owner, 'mira', 'Mira Publisher')
    noah = await inviteHuman(owner, 'noah', 'Noah Editor')
    miraId = (await mira.get<{ actor: Contract.PublicActor }>(`${V1}/auth/me`)).body.actor.id
    noahId = (await noah.get<{ actor: Contract.PublicActor }>(`${V1}/auth/me`)).body.actor.id
    agent = await createAgent(owner, 'Spec Agent')
    projectId = (await owner.post<ClientContract.ProjectResult>(`${V1}/projects`, { name: 'Checkout' })).body.project.id
  })
  afterAll(async () => app?.stop())

  async function create(name: string): Promise<Workflow.WorkflowTemplate> {
    const res = await noah.post<TemplateResult>(`${V1}/projects/${projectId}/workflow-templates`, { name })
    expect(res.status).toBe(201)
    return res.body.template
  }

  /** Start → Spec → Review → Implement → End, Review returning work to Spec. */
  function featureGraph(): Workflow.WorkflowGraph {
    const base = { position: { x: 0, y: 0 }, assigneeId: null, skill: null, evidence: [], approverIds: [] }
    return {
      nodes: [
        { ...base, id: 'start', kind: 'start', title: 'Start' },
        step('spec', 'Write the spec', 200, { assigneeId: noahId, skill: 'alice-spec', evidence: ['Spec diff on the MR'] }),
        step('review', 'Review the spec', 400, { approverIds: [miraId] }),
        step('build', 'Implement', 600, { assigneeId: agent.id, evidence: ['Commit SHA', 'Test results'] }),
        { ...base, id: 'end', kind: 'end', title: 'End', position: { x: 800, y: 0 } },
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

  it('advertises the capability and starts a template as a publishable draft', async () => {
    expect((await owner.get<Contract.ServerInfo>(`${V1}/info`)).body.capabilities).toContain('workflow-templates')
    const template = await create('Feature')
    expect(template).toMatchObject({ projectId, name: 'Feature', draftRevision: 1, latestVersion: null, hasUnpublishedChanges: true, issues: [], publishers: [], canPublish: false, versions: [] })
    expect(template.graph.nodes.map((n) => n.kind)).toEqual(['start', 'step', 'end'])
    const list = (await owner.get<{ items: Workflow.WorkflowTemplateSummary[] }>(`${V1}/projects/${projectId}/workflow-templates`)).body.items
    expect(list.map((t) => t.id)).toContain(template.id)
    expect((await owner.get<TemplateResult>(`${V1}/workflow-templates/${template.id}`)).body.template.canPublish).toBe(true)
  })

  it('saves drafts against the revision they were based on', async () => {
    const t = await create('Draft guard')
    const saved = await noah.put<TemplateResult>(`${V1}/workflow-templates/${t.id}/draft`, { baseRevision: 1, graph: featureGraph() })
    expect(saved.status).toBe(200)
    expect(saved.body.template).toMatchObject({ draftRevision: 2, issues: [] })
    expect(saved.body.template.graph.nodes.find((n) => n.id === 'build')).toMatchObject({ assigneeId: agent.id, evidence: ['Commit SHA', 'Test results'] })

    // คนที่เปิด revision เก่าค้างไว้ต้องโหลดใหม่ ไม่เขียนทับ
    const stale = await owner.put<Err>(`${V1}/workflow-templates/${t.id}/draft`, { baseRevision: 1, name: 'Overwrite' })
    expect(stale.status).toBe(409)
    expect(stale.body.error).toMatchObject({ code: 'CONFLICT', details: { draftRevision: 2 } })

    // บันทึกโดยไม่มีอะไรเปลี่ยน ไม่เพิ่ม revision
    expect((await noah.put<TemplateResult>(`${V1}/workflow-templates/${t.id}/draft`, { baseRevision: 2, graph: featureGraph() })).body.template.draftRevision).toBe(2)

    const malformed = featureGraph()
    malformed.edges.push({ from: 'build', to: 'nowhere', kind: 'next' })
    expect((await noah.put<Err>(`${V1}/workflow-templates/${t.id}/draft`, { baseRevision: 2, graph: malformed })).status).toBe(400)
  })

  it('keeps an incomplete draft but refuses to publish it, explaining what to fix', async () => {
    const t = await create('Incomplete')
    const broken = featureGraph()
    broken.nodes.push(step('orphan', 'Forgotten step', 400))
    broken.edges.push({ from: 'orphan', to: 'end', kind: 'next' }, { from: 'spec', to: 'build', kind: 'request_changes' })
    const reviewNode = broken.nodes.find((n) => n.id === 'review')!
    reviewNode.approverIds = [agent.id]
    const saved = (await noah.put<TemplateResult>(`${V1}/workflow-templates/${t.id}/draft`, { baseRevision: 1, graph: broken })).body.template
    expect(saved.issues.map((i) => i.code).sort()).toEqual(['approver_not_person', 'request_changes_not_backward', 'unreachable'])

    const refused = await owner.post<Err>(`${V1}/workflow-templates/${t.id}/publish`, { draftRevision: saved.draftRevision })
    expect(refused.status).toBe(400)
    expect(refused.body.error.code).toBe('VALIDATION_ERROR')
    expect(refused.body.error.details?.issues?.map((i) => i.code).sort()).toEqual(['approver_not_person', 'request_changes_not_backward', 'unreachable'])
    expect((await owner.get<TemplateResult>(`${V1}/workflow-templates/${t.id}`)).body.template.versions).toEqual([])
  })

  it('lets only the owner and named publishers publish, and only people be publishers', async () => {
    const t = await create('Permissions')
    await noah.put<TemplateResult>(`${V1}/workflow-templates/${t.id}/draft`, { baseRevision: 1, graph: featureGraph() })

    expect((await noah.post<Err>(`${V1}/workflow-templates/${t.id}/publish`, { draftRevision: 2 })).body.error.code).toBe('FORBIDDEN')
    expect((await mira.post<Err>(`${V1}/workflow-templates/${t.id}/publish`, { draftRevision: 2 })).status).toBe(403)

    // Owner เท่านั้นที่ตั้งผู้เผยแพร่ และตั้ง agent ไม่ได้
    expect((await noah.put<Err>(`${V1}/workflow-templates/${t.id}/publishers`, { actorIds: [noahId] })).status).toBe(403)
    expect((await owner.put<Err>(`${V1}/workflow-templates/${t.id}/publishers`, { actorIds: [agent.id] })).body.error.code).toBe('VALIDATION_ERROR')
    const withMira = await owner.put<TemplateResult>(`${V1}/workflow-templates/${t.id}/publishers`, { actorIds: [miraId] })
    expect(withMira.body.template.publishers).toEqual([expect.objectContaining({ id: miraId, displayName: 'Mira Publisher' })])
    expect((await mira.get<TemplateResult>(`${V1}/workflow-templates/${t.id}`)).body.template.canPublish).toBe(true)

    const published = await mira.post<PublishResult>(`${V1}/workflow-templates/${t.id}/publish`, { draftRevision: 2 })
    expect(published.status).toBe(201)
    expect(published.body).toMatchObject({ created: true, version: { version: 1, draftRevision: 2, name: 'Permissions', publishedBy: { id: miraId } } })

    // agent ใช้ Client API ไม่ได้เลย
    const agentHttp = agentClient(app, agent)
    expect([401, 403]).toContain((await agentHttp.post<Err>(`${V1}/workflow-templates/${t.id}/publish`, { draftRevision: 2 })).status)
  })

  it('publishes immutable versions: later edits and versions never change an earlier one', async () => {
    const t = await create('Versions')
    await noah.put<TemplateResult>(`${V1}/workflow-templates/${t.id}/draft`, { baseRevision: 1, graph: featureGraph() })
    const v1 = await owner.post<PublishResult>(`${V1}/workflow-templates/${t.id}/publish`, { draftRevision: 2 })
    expect(v1.status).toBe(201)

    // retry revision เดิมได้ version เดิม ไม่สร้างซ้ำ
    const retry = await owner.post<PublishResult>(`${V1}/workflow-templates/${t.id}/publish`, { draftRevision: 2 })
    expect(retry.status).toBe(200)
    expect(retry.body).toMatchObject({ created: false, version: { id: v1.body.version.id, version: 1 } })
    expect((await owner.get<TemplateResult>(`${V1}/workflow-templates/${t.id}`)).body.template).toMatchObject({ hasUnpublishedChanges: false, latestVersion: { version: 1 } })

    const changed = featureGraph()
    changed.nodes = changed.nodes.map((n) => (n.id === 'build' ? { ...n, title: 'Implement and test' } : n))
    const draft = (await noah.put<TemplateResult>(`${V1}/workflow-templates/${t.id}/draft`, { baseRevision: 2, name: 'Versions v2', graph: changed })).body.template
    expect(draft).toMatchObject({ draftRevision: 3, hasUnpublishedChanges: true })

    // เผยแพร่ revision ที่ไม่ใช่ล่าสุด (และยังไม่เคยเผยแพร่) ไม่ได้
    expect((await owner.post<Err>(`${V1}/workflow-templates/${t.id}/publish`, { draftRevision: 4 })).body.error).toMatchObject({ code: 'CONFLICT', details: { draftRevision: 3 } })

    const v2 = await owner.post<PublishResult>(`${V1}/workflow-templates/${t.id}/publish`, { draftRevision: 3 })
    expect(v2.body.version).toMatchObject({ version: 2, name: 'Versions v2' })

    const first = (await noah.get<{ version: Workflow.WorkflowVersion }>(`${V1}/workflow-templates/${t.id}/versions/1`)).body.version
    expect(first).toMatchObject({ version: 1, name: 'Versions', draftRevision: 2 })
    expect(first.graph).toEqual(featureGraph())
    expect((await noah.get<{ version: Workflow.WorkflowVersion }>(`${V1}/workflow-templates/${t.id}/versions/2`)).body.version.graph.nodes.find((n) => n.id === 'build')?.title).toBe('Implement and test')
    expect((await noah.get<Err>(`${V1}/workflow-templates/${t.id}/versions/3`)).status).toBe(404)
    expect((await owner.get<TemplateResult>(`${V1}/workflow-templates/${t.id}`)).body.template.versions.map((v) => v.version)).toEqual([2, 1])

    // ฐานข้อมูลเองก็ปฏิเสธการแก้ version ที่เผยแพร่แล้ว
    const db = new Database(path.join(app.dataDir, 'alice.db'))
    try {
      expect(() => db.prepare(`UPDATE workflow_template_versions SET name = 'tampered' WHERE id = ?`).run(v1.body.version.id)).toThrow(/immutable/)
    } finally {
      db.close()
    }
  })

  it('records attributed activity and notifies clients', async () => {
    const events = await openClientEvents(owner)
    const t = await create('Activity')
    await noah.put<TemplateResult>(`${V1}/workflow-templates/${t.id}/draft`, { baseRevision: 1, graph: featureGraph() })
    await owner.post<PublishResult>(`${V1}/workflow-templates/${t.id}/publish`, { draftRevision: 2 })
    const activity = (await owner.get<Contract.Page<Contract.ActivityEvent>>(`${V1}/activity?limit=200`)).body.items.filter((e) => e.resourceId === t.id)
    expect(activity.map((e) => [e.verb, e.actor?.displayName])).toEqual([
      ['workflow_template.published', 'Olivia Owner'],
      ['workflow_template.draft_saved', 'Noah Editor'],
      ['workflow_template.created', 'Noah Editor'],
    ])
    await events.waitFor((e) => e.event === 'invalidate' && e.data.kind === 'workflow_template' && e.data.id === t.id && e.data.mutation === 'workflow_template.published')
    events.close()
  })

  it('refuses changes in archived projects and unknown ids', async () => {
    const t = await create('Archived')
    await owner.post(`${V1}/projects/${projectId}/archive`)
    try {
      expect((await noah.post<Err>(`${V1}/projects/${projectId}/workflow-templates`, { name: 'Nope' })).body.error.code).toBe('INVALID_STATE')
      expect((await noah.put<Err>(`${V1}/workflow-templates/${t.id}/draft`, { baseRevision: 1, name: 'Nope' })).body.error.code).toBe('INVALID_STATE')
    } finally {
      await owner.post(`${V1}/projects/${projectId}/restore`)
    }
    expect((await owner.get<Err>(`${V1}/workflow-templates/wft_doesnotexist0000000`)).status).toBe(404)
    expect((await owner.post<Err>(`${V1}/projects/prj_doesnotexist0000000/workflow-templates`, { name: 'X' })).status).toBe(404)
  })
})
