import type * as Contract from '../../src/shared/contracts'
import type * as ClientContract from '../../src/client/client'
import fs from 'node:fs'
import path from 'node:path'
import Database from 'better-sqlite3'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runCli, startApp, tempDataDir, type RunningApp } from '../helpers/app'
import { HttpClient, OWNER, bootstrapOwner, createAgent, inviteHuman } from '../helpers/client'
import { connectMcp } from '../helpers/mcp'
import { APP_VERSION } from '../../src/shared/version'

let app: RunningApp
let owner: HttpClient
let backupDir: string
let snapshotAtBackup: unknown
let agentId: string

async function all<T>(client: HttpClient, url: string): Promise<T[]> {
  const items: T[] = []
  let cursor: string | null = null
  do {
    const sep = url.includes('?') ? '&' : '?'
    const res: import('../helpers/client').ApiResponse<Contract.Page<T>> = await client.get<Contract.Page<T>>(`${url}${sep}limit=200${cursor ? `&cursor=${cursor}` : ''}`)
    items.push(...res.body.items)
    cursor = res.body.nextCursor
  } while (cursor)
  return items
}

/** Everything externally visible through the public API. */
async function snapshot(client: HttpClient) {
  const tasks = await all<Contract.Task>(client, '/api/tasks?archived=all&sort=created')
  const documents = await all<Contract.DocumentSummary>(client, '/api/documents?archived=all')
  return {
    actors: (await client.get<{ items: Contract.PublicActor[] }>('/api/actors')).body.items,
    agents: (await client.get<{ items: ClientContract.AgentRow[] }>('/api/agents')).body.items.map((a) => ({ ...a, tokens: a.tokens.map((t) => ({ ...t, lastUsedAt: null })) })),
    projects: (await client.get<{ items: Contract.Project[] }>('/api/projects?archived=all')).body.items,
    tasks,
    comments: await Promise.all(tasks.map((t) => all<Contract.Comment>(client, `/api/tasks/${t.id}/comments`))),
    relations: await Promise.all(tasks.map(async (t) => (await client.get<Contract.TaskRelations>(`/api/tasks/${t.id}/relations`)).body)),
    documents: await Promise.all(documents.map(async (d) => (await client.get<{ document: Contract.DocumentDetail }>(`/api/documents/${d.id}`)).body.document)),
    revisions: await Promise.all(documents.map((d) => all<Contract.DocumentRevision>(client, `/api/documents/${d.id}/revisions`))),
    documentRelations: await Promise.all(documents.map((d) => all<Contract.DocumentRelation>(client, `/api/documents/${d.id}/relations?direction=outgoing`))),
    activity: await all<Contract.ActivityEvent>(client, '/api/activity'),
  }
}

async function login(url: string) {
  const client = new HttpClient(url)
  await client.post<ClientContract.SignedIn>('/api/auth/login', { username: OWNER.username, password: OWNER.password })
  return client
}

beforeAll(async () => {
  app = await startApp()
  owner = await bootstrapOwner(app)
  await inviteHuman(owner, 'bob', 'Bob')
  const agent = await createAgent(owner, 'Ops Agent')
  agentId = agent.id
  const mcp = await connectMcp(app.url, agent.token)
  const project = (await owner.post<ClientContract.ProjectResult>('/api/projects', { name: 'Ops project', labels: ['ops'] })).body.project
  const t1 = (await owner.post<ClientContract.TaskResult>('/api/tasks', { title: 'Backup me', projectId: project.id, status: 'ready', labels: ['x'] })).body.task
  const t2 = (await owner.post<ClientContract.TaskResult>('/api/tasks', { title: 'Child', parentId: t1.id })).body.task
  await owner.post<ClientContract.TaskResult>(`/api/tasks/${t2.id}/blockers`, { blockerId: t1.id })
  await mcp.ok<ClientContract.TaskResult>('claim_task', { id: t1.id })
  await mcp.ok<ClientContract.CommentResult>('add_comment', { taskId: t1.id, body: 'ความคืบหน้า: 50%' })
  const doc = (await owner.post<ClientContract.DocumentResult>('/api/documents', {
    title: 'Runbook',
    body: 'v1',
    tags: ['operations', 'recovery'],
    searchKeywords: ['restore drill', 'service recovery'],
    status: 'draft',
    ownerId: agent.id,
  })).body.document
  await owner.patch<ClientContract.DocumentResult>(`/api/documents/${doc.id}`, { body: 'v2' })
  await owner.post<ClientContract.DocumentResult>(`/api/documents/${doc.id}/review`, { expectedRevision: 2, markCurrent: true })
  await owner.post<ClientContract.LinkResult>(`/api/documents/${doc.id}/links`, { taskId: t1.id })
  await owner.post<ClientContract.LinkResult>(`/api/documents/${doc.id}/links`, { projectId: project.id })
  const dup = (await owner.post<ClientContract.DocumentResult>('/api/documents', { title: 'Runbook', sourceUrl: 'https://example.com/runbook' })).body.document
  await owner.post<ClientContract.DocumentRelationResult>(`/api/documents/${doc.id}/relations`, { targetId: dup.id, type: 'references' })
  await owner.post<ClientContract.DocumentResult>(`/api/documents/${dup.id}/archive`)
  await mcp.close()

  snapshotAtBackup = await snapshot(owner)
  backupDir = path.join(tempDataDir('backups'), 'b1')
  const res = runCli(['backup', '--out', backupDir], { ALICE_DATA_DIR: app.dataDir })
  expect(res.status, res.stderr).toBe(0)
  // เปลี่ยนข้อมูลหลัง backup — ต้องไม่อยู่ใน restore
  await owner.post<ClientContract.TaskResult>('/api/tasks', { title: 'After backup' })
})
afterAll(async () => app?.stop())

describe('backup and restore', () => {
  it('produces a consistent database and manifest while the server runs', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(backupDir, 'manifest.json'), 'utf8'))
    expect(manifest).toMatchObject({ format: 'alice-backup', formatVersion: 1, appVersion: APP_VERSION, database: { file: 'alice.db' } })
    expect(manifest.counts.tasks).toBe(2)
    expect(manifest.counts.document_revisions).toBe(3)
    expect(manifest.counts.document_tags).toBe(2)
    expect(manifest.counts.document_keywords).toBe(2)
    expect(manifest.counts.document_relations).toBe(1)
    const db = new Database(path.join(backupDir, 'alice.db'), { readonly: true })
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok')
    db.close()
  })

  it('restores into an inactive installation with identical externally visible state', async () => {
    const target = tempDataDir('restore')
    const res = runCli(['restore', '--from', backupDir], { ALICE_DATA_DIR: target })
    expect(res.status, res.stderr).toBe(0)
    const restored = await startApp({ dataDir: target })
    try {
      const client = await login(restored.url)
      const after = await snapshot(client)
      expect(after).toEqual(snapshotAtBackup)
      expect((await client.get<Contract.Page<Contract.SearchResult>>('/api/search?q=backup')).body.items.map((r) => r.title)).toEqual(['Backup me'])
      expect((await client.get<Contract.Page<Contract.SearchResult>>('/api/search?q=restore%20drill')).body.items[0]).toMatchObject({ title: 'Runbook', match: { field: 'keyword', value: 'restore drill' } })
    } finally {
      await restored.stop()
    }
  })

  it('refuses tampered, incompatible and invalid backups without touching the target', () => {
    const tampered = path.join(tempDataDir('tamper'), 'b')
    fs.cpSync(backupDir, tampered, { recursive: true })
    const file = path.join(tampered, 'alice.db')
    const bytes = fs.readFileSync(file)
    bytes[bytes.length - 100] ^= 0xff
    fs.writeFileSync(file, bytes)
    const target = tempDataDir('restore-bad')
    const res = runCli(['restore', '--from', tampered], { ALICE_DATA_DIR: target })
    expect(res.status).toBe(1)
    expect(res.stderr).toContain('checksum does not match')
    expect(fs.existsSync(path.join(target, 'alice.db'))).toBe(false)

    const newer = path.join(tempDataDir('newer'), 'b')
    fs.cpSync(backupDir, newer, { recursive: true })
    const manifest = JSON.parse(fs.readFileSync(path.join(newer, 'manifest.json'), 'utf8'))
    fs.writeFileSync(path.join(newer, 'manifest.json'), JSON.stringify({ ...manifest, schemaVersion: 999 }))
    const res2 = runCli(['restore', '--from', newer], { ALICE_DATA_DIR: target })
    expect(res2.stderr).toContain('newer than this Alice')

    const res3 = runCli(['restore', '--from', tempDataDir('empty')], { ALICE_DATA_DIR: target })
    expect(res3.stderr).toContain('not an Alice backup')
    expect(fs.readdirSync(target)).toEqual([])
  })

  it('refuses to replace a running or existing installation unless explicitly asked', async () => {
    const running = runCli(['restore', '--from', backupDir, '--replace-existing'], { ALICE_DATA_DIR: app.dataDir })
    expect(running.status).toBe(1)
    expect(running.stderr).toMatch(/Alice is running \(pid \d+\)/)

    const target = tempDataDir('existing')
    expect(runCli(['restore', '--from', backupDir], { ALICE_DATA_DIR: target }).status).toBe(0)
    const again = runCli(['restore', '--from', backupDir], { ALICE_DATA_DIR: target })
    expect(again.stderr).toContain('--replace-existing')
    const replaced = runCli(['restore', '--from', backupDir, '--replace-existing'], { ALICE_DATA_DIR: target })
    expect(replaced.status).toBe(0)
    expect(replaced.stdout).toContain('previous database moved to')
    expect(fs.readdirSync(target).some((f) => f.startsWith('pre-restore-'))).toBe(true)
  })

  it('refuses a second server on the same data directory', async () => {
    await expect(startApp({ dataDir: app.dataDir })).rejects.toThrow(/Another Alice server/)
  })
})

describe('portable export', () => {
  it('writes JSON for every entity and Markdown with collision-safe paths, without secrets', () => {
    const out = path.join(tempDataDir('export'), 'e')
    const res = runCli(['export', '--out', out], { ALICE_DATA_DIR: app.dataDir })
    expect(res.status, res.stderr).toBe(0)
    const data = JSON.parse(fs.readFileSync(path.join(out, 'workspace.json'), 'utf8')) as Record<string, unknown> & {
      tasks: Array<Pick<Contract.Task, 'id' | 'title' | 'parentId'> & { markdown: string }>
      documents: Array<Pick<Contract.DocumentSummary, 'id' | 'title' | 'status'> & { body?: string; markdown: string }>
    }
    expect(data).toMatchObject({ format: 'alice-export', formatVersion: 4 })
    for (const key of ['actors', 'projects', 'tasks', 'taskBlockers', 'comments', 'documents', 'documentRevisions', 'taskDocuments', 'projectDocuments', 'documentTags', 'documentKeywords', 'documentRelations', 'activity']) {
      const collection = data[key]
      expect(Array.isArray(collection), key).toBe(true)
      if (!Array.isArray(collection)) throw new Error(`Missing export collection ${key}`)
      expect(collection.length, key).toBeGreaterThan(0)
    }
    expect(data.tasks.find((t) => t.title === 'Child')!.parentId).toBeTruthy()
    const exportedRunbook = data.documents.find((document) => document.body === undefined && document.status === 'current')
    expect(exportedRunbook).toMatchObject({
      title: 'Runbook',
      status: 'current',
      ownerId: agentId,
      tags: ['operations', 'recovery'],
      searchKeywords: ['restore drill', 'service recovery'],
      reviewedRevision: 2,
      reviewedBy: expect.any(String),
      reviewedAt: expect.any(String),
    })
    expect(data.documentRelations).toEqual([
      expect.objectContaining({ sourceDocumentId: exportedRunbook!.id, targetDocumentId: expect.any(String), type: 'references', createdBy: expect.any(String) }),
    ])
    const raw = fs.readFileSync(path.join(out, 'workspace.json'), 'utf8')
    expect(raw).not.toMatch(/scrypt\$|password|token_hash|alice_at_/)

    const docs = fs.readdirSync(path.join(out, 'documents'))
    expect(docs.filter((f) => f.startsWith('runbook--'))).toHaveLength(2)
    // อ่านไฟล์ของเอกสารที่ตรวจข้างบนตาม path ใน workspace.json: ห้ามเลือกจากเนื้อหา เพราะ id สุ่มอาจมีคำที่ค้นหาปนอยู่
    const runbook = fs.readFileSync(path.join(out, exportedRunbook!.markdown), 'utf8')
    expect(runbook).toMatch(new RegExp(`^---\\nid: "${exportedRunbook!.id}"`))
    expect(runbook).toContain('status: "current"')
    expect(runbook).toContain('searchKeywords: ["restore drill","service recovery"]')
    expect(runbook).toContain('relations: [{')
    const taskMd = fs.readFileSync(path.join(out, data.tasks.find((t) => t.title === 'Backup me')!.markdown), 'utf8')
    expect(taskMd).toContain('# Backup me')
    expect(taskMd).toContain('ความคืบหน้า: 50%')
    expect(taskMd).toContain('Ops Agent (agent)')
    expect(runCli(['export', '--out', out], { ALICE_DATA_DIR: app.dataDir }).stderr).toContain('not empty')
  })
})

describe('maintenance purge', () => {
  it('dry-runs exact effects, requires confirmation, and never purges the system project', async () => {
    const project = (await owner.post<ClientContract.ProjectResult>('/api/projects', { name: 'Doomed project' })).body.project
    const task = (await owner.post<ClientContract.TaskResult>('/api/tasks', { title: 'Doomed task', projectId: project.id })).body.task
    await owner.post<ClientContract.CommentResult>(`/api/tasks/${task.id}/comments`, { body: 'zeppelin comment' })
    await owner.post<ClientContract.TaskResult>(`/api/tasks/${task.id}/archive`)
    await owner.post<ClientContract.ProjectResult>(`/api/projects/${project.id}/archive`)
    const keepProject = (await owner.post<ClientContract.ProjectResult>('/api/projects', { name: 'Archived but busy' })).body.project
    await owner.post<ClientContract.TaskResult>('/api/tasks', { title: 'Still here', projectId: keepProject.id })
    await owner.post<ClientContract.ProjectResult>(`/api/projects/${keepProject.id}/archive`)
    // project ที่มี workflow template เก็บไว้เป็นหลักฐาน แม้ไม่มี task เหลือ
    const workflowProject = (await owner.post<ClientContract.ProjectResult>('/api/projects', { name: 'Has a workflow' })).body.project
    const template = (await owner.post<{ template: { id: string } }>(`/client/v1/projects/${workflowProject.id}/workflow-templates`, { name: 'Feature' })).body.template
    await owner.post(`/client/v1/workflow-templates/${template.id}/publish`, { draftRevision: 1 })
    // task ที่อยู่ใน run (ทั้งงานและ task ของขั้น) ไม่ถูก purge แม้ archive แล้ว
    const feature = (await owner.post<ClientContract.TaskResult>('/api/tasks', { title: 'Run feature', projectId: workflowProject.id, status: 'ready', workflowTemplateId: template.id })).body.task
    const run = (await owner.get<{ run: { steps: Array<{ task: { id: string } | null }> } }>(`/client/v1/workflow-runs/${feature.workflow!.runId}`)).body.run
    const stepTaskId = run.steps[0].task!.id
    await owner.post(`/api/tasks/${stepTaskId}/archive`)
    await owner.post(`/api/tasks/${feature.id}/archive`)
    await owner.post<ClientContract.ProjectResult>(`/api/projects/${workflowProject.id}/archive`)
    const doc = (await owner.post<ClientContract.DocumentResult>('/api/documents', { title: 'Churned', body: 'r1' })).body.document
    await owner.patch<ClientContract.DocumentResult>(`/api/documents/${doc.id}`, { body: 'r2' })
    await owner.patch<ClientContract.DocumentResult>(`/api/documents/${doc.id}`, { body: 'r3' })
    await new Promise((r) => setTimeout(r, 20))
    const cutoff = new Date().toISOString()

    const dry = runCli(['purge', '--before', cutoff, '--archived', '--revisions'], { ALICE_DATA_DIR: app.dataDir })
    expect(dry.status, dry.stderr).toBe(0)
    expect(dry.stdout).toContain('archived tasks (with their comments, labels and links): 1')
    expect(dry.stdout).toContain('archived projects: 1 (skipped 2 that still contain tasks or workflow templates)')
    expect(dry.stdout).toMatch(/document revisions \(superseded\): \d+/)
    expect(dry.stdout).toContain('archived documents (with all revisions and links): 1')
    const code = /--confirm ([0-9a-f]{12})/.exec(dry.stdout)![1]
    expect((await owner.get<{ task: Contract.Task }>(`/api/tasks/${task.id}`)).status).toBe(200)

    expect(runCli(['purge', '--before', cutoff, '--archived', '--revisions', '--execute'], { ALICE_DATA_DIR: app.dataDir }).stderr).toContain('--confirm')
    expect(runCli(['purge', '--before', cutoff, '--archived', '--revisions', '--execute', '--confirm', '000000000000'], { ALICE_DATA_DIR: app.dataDir }).stderr).toContain('does not match')

    const exec = runCli(['purge', '--before', cutoff, '--archived', '--revisions', '--execute', '--confirm', code], { ALICE_DATA_DIR: app.dataDir })
    expect(exec.status, exec.stderr).toBe(0)
    expect((await owner.get<{ task: Contract.Task }>(`/api/tasks/${task.id}`)).status).toBe(404)
    expect((await owner.get<{ project: Contract.Project }>(`/api/projects/${project.id}`)).status).toBe(404)
    expect((await owner.get<{ project: Contract.Project }>(`/api/projects/${keepProject.id}`)).status).toBe(200)
    expect((await owner.get<{ project: Contract.Project }>(`/api/projects/${workflowProject.id}`)).status).toBe(200)
    expect((await owner.get<{ task: Contract.Task }>(`/api/tasks/${stepTaskId}`)).status).toBe(200)
    expect((await owner.get<{ task: Contract.Task }>(`/api/tasks/${feature.id}`)).status).toBe(200)
    expect((await owner.get<Contract.Page<Contract.SearchResult>>('/api/search?q=zeppelin&archived=all')).body.items).toHaveLength(0)
    const revisions = (await owner.get<Contract.Page<Contract.DocumentRevision>>(`/api/documents/${doc.id}/revisions`)).body.items
    expect(revisions.map((r) => r.number)).toEqual([3])
    expect((await owner.get<{ document: Contract.DocumentDetail }>(`/api/documents/${doc.id}`)).body.document.body).toBe('r3')
    const projects = (await owner.get<{ items: Contract.Project[] }>('/api/projects?archived=all')).body.items
    expect(projects.filter((p) => p.isSystem)).toHaveLength(1)
    const latest = (await owner.get<Contract.Page<Contract.ActivityEvent>>('/api/activity?limit=1')).body.items[0]
    expect(latest).toMatchObject({ verb: 'maintenance.purged', actor: { displayName: 'Olivia Owner' } })

    expect(runCli(['purge', '--before', '2999-01-01', '--archived'], { ALICE_DATA_DIR: app.dataDir }).stderr).toContain('future')
    expect(runCli(['purge', '--before', cutoff], { ALICE_DATA_DIR: app.dataDir }).stderr).toContain('at least one scope')
  })
})
