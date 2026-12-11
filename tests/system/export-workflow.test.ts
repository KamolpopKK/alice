import type * as Contract from '../../src/shared/contracts'
import type * as ClientContract from '../../src/client/client'
import type * as Workflow from '../../src/shared/workflows'
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runCli, startApp, tempDataDir, type RunningApp } from '../helpers/app'
import { HttpClient, bootstrapOwner, inviteHuman } from '../helpers/client'
import { startFakeGitLab, type FakeGitLab } from '../helpers/gitlab'

const V1 = '/client/v1'
const READ_TOKEN = 'fake-read-token-export-0007'
const sha = (c: string) => c.repeat(40)
const MAIN = sha('a')
const SPEC_HEAD = sha('b')

type Rows = Array<Record<string, unknown>>

/** Export carries workflows, their runs and the Product Spec link, so a workspace can be audited or moved later. */
describe('workspace export with workflows and Product Spec', () => {
  let gitlab: FakeGitLab
  let app: RunningApp
  let owner: HttpClient
  let miraId: string
  let projectId: string
  let runId: string
  let taskId: string

  beforeAll(async () => {
    gitlab = await startFakeGitLab({
      tokens: { [READ_TOKEN]: ['read_api'] },
      refs: { 'acme/checkout': { main: MAIN } },
      commits: { [MAIN]: { 'specs/overview.md': '# v1\n' }, [SPEC_HEAD]: { 'specs/overview.md': '# v2\n' } },
      mergeRequests: { 'acme/checkout': { 8: { title: 'Wallets', sourceBranch: 'feature/wallets', targetBranch: 'main', baseSha: MAIN, headSha: SPEC_HEAD } } },
    })
    app = await startApp({ env: { ALICE_GITLAB_URL: gitlab.url, ALICE_GITLAB_TOKEN_SPEC: READ_TOKEN } })
    owner = await bootstrapOwner(app)
    const mira = await inviteHuman(owner, 'mira', 'Mira Analyst')
    miraId = (await mira.get<{ actor: Contract.PublicActor }>(`${V1}/auth/me`)).body.actor.id
    projectId = (await owner.post<ClientContract.ProjectResult>(`${V1}/projects`, { name: 'Checkout' })).body.project.id
    await owner.put(`${V1}/projects/${projectId}/members/${miraId}`)
    await owner.post(`${V1}/projects/${projectId}/milestones`, { title: 'Pilot', dueDate: '2027-01-15' })
    await owner.put(`${V1}/projects/${projectId}/spec-binding`, { gitlabProject: 'acme/checkout', specPath: 'specs', defaultBranch: 'main', credential: 'spec', readerIds: [miraId] })

    const base = { position: { x: 0, y: 0 }, assigneeId: null, skill: null, evidence: [], approverIds: [] }
    const t = (await owner.post<{ template: Workflow.WorkflowTemplate }>(`${V1}/projects/${projectId}/workflow-templates`, { name: 'Delivery' })).body.template
    await owner.put(`${V1}/workflow-templates/${t.id}/draft`, {
      baseRevision: t.draftRevision,
      graph: {
        nodes: [
          { ...base, id: 'start', kind: 'start', title: 'Start' },
          { ...base, id: 'spec', kind: 'step', title: 'Write the spec' },
          { ...base, id: 'review', kind: 'step', title: 'Review the spec', approverIds: [miraId] },
          { ...base, id: 'end', kind: 'end', title: 'End' },
        ],
        edges: [
          { from: 'start', to: 'spec', kind: 'next' },
          { from: 'spec', to: 'review', kind: 'next' },
          { from: 'review', to: 'end', kind: 'next' },
          { from: 'review', to: 'spec', kind: 'request_changes' },
        ],
      },
    })
    await owner.post(`${V1}/workflow-templates/${t.id}/publish`, { draftRevision: t.draftRevision + 1 })
    await owner.put(`${V1}/workflow-templates/${t.id}/publishers`, { actorIds: [miraId] })

    const task = (await owner.post<ClientContract.TaskResult>(`${V1}/tasks`, { title: 'Add wallets', projectId, status: 'ready', workflowTemplateId: t.id })).body.task
    const run = (await owner.get<{ run: Workflow.WorkflowRun }>(`${V1}/workflow-runs/${task.workflow!.runId}`)).body.run
    runId = run.id
    taskId = task.id
    const snap = await owner.post<{ snapshot: { id: string } }>(`${V1}/workflow-runs/${runId}/spec-snapshots`, { mergeRequestIid: 8 })
    expect(snap.status).toBe(201)
    await owner.patch(`${V1}/tasks/${task.id}`, { status: 'done' })
    const decided = await mira.post(`${V1}/workflow-runs/${runId}/steps/review/decision`, { decision: 'approve', snapshotId: snap.body.snapshot.id, note: 'Looks right' })
    expect(decided.status, JSON.stringify(decided.body)).toBe(201)
  })
  afterAll(async () => {
    await app?.stop()
    await gitlab?.close()
  })

  it('exports templates, versions, publishers, runs, decisions, spec links, milestones and members without the token', () => {
    const out = path.join(tempDataDir('export-workflow'), 'e')
    const res = runCli(['export', '--out', out], { ALICE_DATA_DIR: app.dataDir })
    expect(res.status, res.stderr).toBe(0)
    const raw = fs.readFileSync(path.join(out, 'workspace.json'), 'utf8')
    const data = JSON.parse(raw) as Record<string, Rows> & { formatVersion: number }
    expect(data.formatVersion).toBe(5)

    expect(data.projectMembers).toEqual(expect.arrayContaining([expect.objectContaining({ projectId, actorId: miraId })]))
    expect(data.milestones).toEqual([expect.objectContaining({ projectId, title: 'Pilot', dueDate: '2027-01-15', completedAt: null })])
    expect(data.specBindings).toEqual([expect.objectContaining({ projectId, gitlabProject: 'acme/checkout', specPath: 'specs', defaultBranch: 'main', credential: 'spec' })])
    expect(data.specReaders).toEqual([{ projectId, actorId: miraId }])

    // ทุกโปรเจกต์มี Basic ที่ระบบสร้างด้วย
    expect(data.workflowTemplates.filter((t) => t.name === 'Basic').length).toBeGreaterThan(0)
    const template = data.workflowTemplates.find((t) => t.name === 'Delivery')!
    expect(template).toMatchObject({ projectId, name: 'Delivery', draftGraph: { nodes: expect.any(Array), edges: expect.any(Array) } })
    expect(data.workflowTemplateVersions.filter((v) => v.templateId === template.id)).toEqual([expect.objectContaining({ templateId: template.id, version: 1, graph: expect.objectContaining({ nodes: expect.any(Array) }) })])
    expect(data.workflowTemplatePublishers).toEqual([expect.objectContaining({ templateId: template.id, actorId: miraId })])

    expect(data.workflowRuns).toEqual([expect.objectContaining({ id: runId, projectId, templateId: template.id, status: 'done', specGated: true })])
    expect(data.workflowRunSteps.map((s) => [s.nodeId, s.status])).toEqual(expect.arrayContaining([['spec', 'done'], ['review', 'done']]))
    // v5: Default ของโปรเจกต์, workflow ที่ task ผูก และคนถือขั้นล่าสุด
    const project = data.projects.find((p) => p.id === projectId)!
    const basic = data.workflowTemplates.find((t) => t.projectId === projectId && t.name === 'Basic')!
    expect(project.defaultWorkflowTemplateId).toBe(basic.id)
    const version = data.workflowTemplateVersions.find((v) => v.templateId === template.id)!
    expect(data.tasks.find((t) => t.id === taskId)).toMatchObject({ workflowVersionId: version.id })
    expect(data.tasks.every((t) => typeof t.workflowVersionId === 'string')).toBe(true)
    expect(data.workflowRunSteps.find((s) => s.nodeId === 'review')).toMatchObject({ lastAssigneeId: miraId, taskId: null })
    const [snapshot] = data.workflowSpecSnapshots
    expect(snapshot).toMatchObject({ runId, mrIid: 8, mrDraft: expect.any(Boolean), headSha: SPEC_HEAD, files: expect.any(Array) })
    expect(data.workflowStepDecisions).toEqual([
      expect.objectContaining({ runId, nodeId: 'review', decision: 'approved', snapshotId: snapshot.id, note: 'Looks right', decidedBy: miraId }),
    ])

    expect(raw).not.toContain(READ_TOKEN)
    expect(raw).not.toMatch(/scrypt\$|password|token_hash|alice_at_/)
  })
})
