import type * as Contract from '../../src/shared/contracts'
import type * as ClientContract from '../../src/client/client'
import type * as Workflow from '../../src/shared/workflows'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startApp, type RunningApp } from '../helpers/app'
import { HttpClient, agentClient, bootstrapOwner, createAgent, inviteHuman, type AgentHandle } from '../helpers/client'
import { openClientEvents } from '../helpers/sse'
import { tempDataDir } from '../helpers/app'
import { migrate, openDatabase } from '../../src/server/db/database'
import { MIGRATIONS } from '../../src/server/db/migrations'
import { ensureWorkspace } from '../../src/server/domain/workspace'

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

  it('gives every project a published Basic Default and lets owners or publishers switch it', async () => {
    const created = (await owner.post<ClientContract.ProjectResult>(`${V1}/projects`, { name: 'Defaults' })).body.project
    expect(created.defaultWorkflowTemplateId).toMatch(/^wft_/)
    const list = (await owner.get<{ items: Workflow.WorkflowTemplateSummary[] }>(`${V1}/projects/${created.id}/workflow-templates`)).body.items
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ id: created.defaultWorkflowTemplateId, name: 'Basic', isDefault: true, hasSteps: false, hasUnpublishedChanges: false })
    expect(list[0].latestVersion?.version).toBe(1)
    const untitled = (await owner.get<{ items: Contract.Project[] }>(`${V1}/projects`)).body.items.find((p) => p.isSystem)!
    expect(untitled.defaultWorkflowTemplateId).toMatch(/^wft_/)

    // Start → End เผยแพร่ได้
    const quick = (await noah.post<TemplateResult>(`${V1}/projects/${created.id}/workflow-templates`, { name: 'Quick' })).body.template
    const base = { position: { x: 0, y: 0 }, assigneeId: null, skill: null, evidence: [], approverIds: [] }
    const empty = { nodes: [{ ...base, id: 'start', kind: 'start' as const, title: 'Start' }, { ...base, id: 'end', kind: 'end' as const, title: 'End' }], edges: [{ from: 'start', to: 'end', kind: 'next' as const }] }
    const saved = (await noah.put<TemplateResult>(`${V1}/workflow-templates/${quick.id}/draft`, { baseRevision: 1, graph: empty })).body.template
    expect(saved.issues).toEqual([])
    expect((await owner.post<PublishResult>(`${V1}/workflow-templates/${quick.id}/publish`, { draftRevision: saved.draftRevision })).status).toBe(201)

    // ยังไม่ publish หรือคนละโปรเจกต์ → VALIDATION_ERROR, คนที่ publish ไม่ได้ → FORBIDDEN
    const draftOnly = (await noah.post<TemplateResult>(`${V1}/projects/${created.id}/workflow-templates`, { name: 'Draft only' })).body.template
    expect((await owner.put<Err>(`${V1}/projects/${created.id}/default-workflow`, { templateId: draftOnly.id })).body.error.code).toBe('VALIDATION_ERROR')
    expect((await owner.put<Err>(`${V1}/projects/${projectId}/default-workflow`, { templateId: quick.id })).body.error.code).toBe('VALIDATION_ERROR')
    expect((await noah.put<Err>(`${V1}/projects/${created.id}/default-workflow`, { templateId: quick.id })).body.error.code).toBe('FORBIDDEN')

    await owner.put(`${V1}/workflow-templates/${quick.id}/publishers`, { actorIds: [miraId] })
    const switched = await mira.put<ClientContract.ProjectResult>(`${V1}/projects/${created.id}/default-workflow`, { templateId: quick.id })
    expect(switched.status).toBe(200)
    expect(switched.body.project.defaultWorkflowTemplateId).toBe(quick.id)
    const after = (await owner.get<{ items: Workflow.WorkflowTemplateSummary[] }>(`${V1}/projects/${created.id}/workflow-templates`)).body.items
    expect(after.filter((t) => t.isDefault).map((t) => t.id)).toEqual([quick.id])
    const activity = (await owner.get<{ items: Array<{ verb: string; data: Record<string, unknown> }> }>(`${V1}/activity?resourceType=project&resourceId=${created.id}`)).body.items
    expect(activity.some((a) => a.verb === 'project.updated' && JSON.stringify(a.data).includes(quick.id))).toBe(true)
  })
})

it('boot gives projects from before the upgrade a Basic Default exactly once and binds their tasks', () => {
  const file = path.join(tempDataDir('workflow-defaults-upgrade'), 'alice.db')
  const db = openDatabase(file)
  migrate(db, MIGRATIONS.slice(0, 36))
  const now = new Date().toISOString()
  db.prepare("INSERT INTO workspaces(id,name,created_at) VALUES('wsp_old_defaults','Old',?)").run(now)
  db.prepare("INSERT INTO installation(key,value) VALUES('workspace_id','wsp_old_defaults')").run()
  db.prepare("INSERT INTO projects(id,workspace_id,name,description,labels,created_at,updated_at) VALUES('prj_old_defaults','wsp_old_defaults','Old','','[]',?,?)").run(now, now)
  db.prepare("INSERT INTO actors(id,workspace_id,kind,display_name,is_owner,created_at,updated_at) VALUES('usr_old_defaults','wsp_old_defaults','human','Owner',1,?,?)").run(now, now)
  db.prepare(
    "INSERT INTO tasks(id,workspace_id,project_id,title,description,status,priority,priority_rank,labels,created_by,updated_by,created_at,updated_at) VALUES('tsk_old_defaults','wsp_old_defaults','prj_old_defaults','Old task','','ready','none',0,'[]','usr_old_defaults','usr_old_defaults',?,?)",
  ).run(now, now)
  migrate(db)
  ensureWorkspace(db)
  ensureWorkspace(db)
  const rows = db.prepare('SELECT p.id, p.default_workflow_template_id AS d, (SELECT count(*) FROM workflow_templates t WHERE t.project_id = p.id) AS n FROM projects p').all() as Array<{ id: string; d: string | null; n: number }>
  expect(rows.length).toBe(2)
  for (const r of rows) {
    expect(r.d).toMatch(/^wft_/)
    expect(r.n).toBe(1)
  }
  expect((db.prepare('SELECT count(*) AS n FROM workflow_template_versions').get() as { n: number }).n).toBe(2)
  // task เดิมผูกกับ Basic ของโปรเจกต์ตัวเอง
  const bound = db.prepare("SELECT v.version, t.name FROM tasks k JOIN workflow_template_versions v ON v.id = k.workflow_version_id JOIN workflow_templates t ON t.id = v.template_id WHERE k.id = 'tsk_old_defaults'").get()
  expect(bound).toEqual({ version: 1, name: 'Basic' })
  db.close()
})
