import type * as Contract from '../../src/shared/contracts'
import type * as ClientContract from '../../src/client/client'
import type * as Spec from '../../src/shared/product-spec'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startApp, type RunningApp } from '../helpers/app'
import { HttpClient, agentClient, bootstrapOwner, createAgent, inviteHuman, type AgentHandle } from '../helpers/client'
import { startFakeGitLab, type FakeGitLab } from '../helpers/gitlab'
import { connectMcp, type McpHandle } from '../helpers/mcp'

const V1 = '/client/v1'
type Err = { error: { code: string; message: string; details?: unknown } }

// token ปลอมสำหรับ fake GitLab เท่านั้น
const READ_TOKEN = 'fake-read-token-0001'
const WRITE_TOKEN = 'fake-write-token-0002'
const MAIN = 'a'.repeat(40)
const V2 = 'b'.repeat(40)
const SECRET_WORD = 'zephyrquokka'

/** Product Spec: a project's spec folder in GitLab, readable only by people the owner allows, never written. */
describe('product spec', () => {
  let gitlab: FakeGitLab
  let app: RunningApp
  let owner: HttpClient
  let mira: HttpClient
  let miraId: string
  let bob: HttpClient
  let reader: AgentHandle
  let outsider: AgentHandle
  let readerMcp: McpHandle
  let outsiderMcp: McpHandle
  let projectId: string

  const binding = (extra: Partial<Spec.SpecBinding & { readerIds: string[] }> = {}) => ({
    gitlabProject: 'acme/checkout',
    specPath: 'specs',
    defaultBranch: 'main',
    credential: 'spec',
    readerIds: [miraId, reader.id],
    ...extra,
  })

  beforeAll(async () => {
    gitlab = await startFakeGitLab({
      tokens: { [READ_TOKEN]: ['read_api', 'read_repository'], [WRITE_TOKEN]: ['api', 'read_api'] },
      refs: { 'acme/checkout': { main: MAIN, 'spec-v2': V2 } },
      commits: {
        [MAIN]: {
          'specs/overview.md': `# Checkout\n\nGuest checkout keeps the ${SECRET_WORD} rule.\n`,
          'specs/flows/pay.md': '# Pay\n',
          'secrets.txt': 'outside the spec folder',
          'README.md': 'repo readme',
        },
        [V2]: { 'specs/overview.md': '# Checkout v2\n', 'specs/flows/pay.md': '# Pay v2\n', 'specs/flows/refund.md': '# Refund\n' },
      },
      perPage: 2,
    })
    app = await startApp({ env: { ALICE_GITLAB_URL: gitlab.url, ALICE_GITLAB_TOKEN_SPEC: READ_TOKEN, ALICE_GITLAB_TOKEN_WIDE: WRITE_TOKEN } })
    owner = await bootstrapOwner(app)
    mira = await inviteHuman(owner, 'mira', 'Mira Analyst')
    miraId = (await mira.get<{ actor: Contract.PublicActor }>(`${V1}/auth/me`)).body.actor.id
    bob = await inviteHuman(owner, 'bob', 'Bob Builder')
    reader = await createAgent(owner, 'Spec Reader')
    outsider = await createAgent(owner, 'Other Agent')
    readerMcp = await connectMcp(app.url, reader.token)
    outsiderMcp = await connectMcp(app.url, outsider.token)
    projectId = (await owner.post<ClientContract.ProjectResult>(`${V1}/projects`, { name: 'Checkout' })).body.project.id
  })
  afterAll(async () => {
    await readerMcp?.close()
    await outsiderMcp?.close()
    await app?.stop()
    await gitlab?.close()
  })

  it('advertises the capability and starts with nothing connected', async () => {
    expect((await owner.get<Contract.ServerInfo>(`${V1}/info`)).body.capabilities).toContain('product-spec')
    const view = (await owner.get<Spec.SpecBindingView>(`${V1}/projects/${projectId}/spec-binding`)).body
    expect(view).toEqual({ binding: null, connected: false, canRead: false, canManage: true, credentials: ['spec', 'wide'] })
    expect((await mira.get<Spec.SpecBindingView>(`${V1}/projects/${projectId}/spec-binding`)).body).toMatchObject({ canManage: false, credentials: [] })
    expect((await owner.get<Err>(`${V1}/projects/${projectId}/spec/files`)).body.error.code).toBe('NOT_FOUND')
  })

  it('lets only the owner connect, and only with a read-only credential, an existing project and folder', async () => {
    const url = `${V1}/projects/${projectId}/spec-binding`
    expect((await mira.put<Err>(url, binding())).status).toBe(403)
    const wide = await owner.put<Err>(url, binding({ credential: 'wide' }))
    expect(wide.status).toBe(403)
    expect(wide.body.error.message).toContain('read-only')
    expect((await owner.put<Err>(url, binding({ credential: 'missing' }))).body.error.code).toBe('INVALID_STATE')
    expect((await owner.put<Err>(url, binding({ gitlabProject: 'acme/nope' }))).body.error.code).toBe('NOT_FOUND')
    expect((await owner.put<Err>(url, binding({ defaultBranch: 'nope' }))).body.error.code).toBe('NOT_FOUND')
    expect((await owner.put<Err>(url, binding({ specPath: 'docs' }))).body.error.code).toBe('VALIDATION_ERROR')
    expect((await owner.put<Err>(url, binding({ specPath: '../etc' }))).body.error.code).toBe('VALIDATION_ERROR')
    expect((await owner.get<Spec.SpecBindingView>(url)).body.connected).toBe(false)

    const ok = await owner.put<Spec.SpecBindingView>(url, binding())
    expect(ok.status).toBe(200)
    expect(ok.body).toMatchObject({ connected: true, canRead: true, binding: { gitlabProject: 'acme/checkout', specPath: 'specs', defaultBranch: 'main', credential: 'spec' } })
    expect(ok.body.binding!.readers.map((r) => r.displayName).sort()).toEqual(['Mira Analyst', 'Spec Reader'])
    const activity = (await owner.get<Contract.Page<Contract.ActivityEvent>>(`${V1}/activity?resourceType=project`)).body.items
    expect(activity.map((e) => e.verb)).toContain('project.spec_connected')
  })

  it('shows readers the files and content at a ref with its commit, and refuses everyone else on every path', async () => {
    const files = (await mira.get<Spec.SpecTree>(`${V1}/projects/${projectId}/spec/files`)).body
    expect(files).toEqual({ ref: 'main', commitSha: MAIN, files: [{ path: 'flows/pay.md' }, { path: 'overview.md' }] })
    const file = (await mira.get<{ file: Spec.SpecFileContent }>(`${V1}/projects/${projectId}/spec/file?path=overview.md`)).body.file
    expect(file).toMatchObject({ path: 'overview.md', ref: 'main', commitSha: MAIN })
    expect(file.content).toContain(SECRET_WORD)

    // เปลี่ยน ref: เห็นไฟล์และ commit ของ ref นั้น
    const v2 = (await mira.get<Spec.SpecTree>(`${V1}/projects/${projectId}/spec/files?ref=spec-v2`)).body
    expect(v2).toMatchObject({ ref: 'spec-v2', commitSha: V2 })
    expect(v2.files.map((f) => f.path)).toEqual(['flows/pay.md', 'flows/refund.md', 'overview.md'])
    expect((await mira.get<{ file: Spec.SpecFileContent }>(`${V1}/projects/${projectId}/spec/file?path=overview.md&ref=${V2}`)).body.file.content).toBe('# Checkout v2\n')

    // agent ที่ owner อนุญาตอ่านผ่าน MCP ได้
    const viaMcp = await readerMcp.ok<{ file: Spec.SpecFileContent }>('read_spec_file', { projectId, path: 'flows/pay.md' })
    expect(viaMcp.file).toMatchObject({ commitSha: MAIN, content: '# Pay\n' })
    expect((await readerMcp.ok<Spec.SpecTree>('list_spec_files', { projectId })).files).toHaveLength(2)

    // คนที่ไม่ได้รับอนุญาต: เห็นแค่ว่ามีสเปก แต่ไม่เห็นที่อยู่และอ่านไม่ได้ทุกทาง
    expect((await bob.get<Spec.SpecBindingView>(`${V1}/projects/${projectId}/spec-binding`)).body).toEqual({ binding: null, connected: true, canRead: false, canManage: false, credentials: [] })
    expect((await bob.get<Err>(`${V1}/projects/${projectId}/spec/files`)).status).toBe(403)
    expect((await bob.get<Err>(`${V1}/projects/${projectId}/spec/file?path=overview.md`)).status).toBe(403)
    expect((await outsiderMcp.call('read_spec_file', { projectId, path: 'overview.md' })).error?.code).toBe('FORBIDDEN')
    expect((await outsiderMcp.call('list_spec_files', { projectId })).error?.code).toBe('FORBIDDEN')
    expect((await agentClient(app, outsider).get<Err>(`${V1}/projects/${projectId}/spec/files`)).status).toBeGreaterThanOrEqual(401)
  })

  it('never leaves the spec folder', async () => {
    for (const path of ['../secrets.txt', 'flows/../../secrets.txt', '/secrets.txt', './overview.md', 'flows\\..\\..\\secrets.txt']) {
      const res = await mira.get<Err>(`${V1}/projects/${projectId}/spec/file?path=${encodeURIComponent(path)}`)
      expect(res.body.error.code, path).toBe('VALIDATION_ERROR')
    }
    expect((await readerMcp.call('read_spec_file', { projectId, path: '../README.md' })).error?.code).toBe('VALIDATION_ERROR')
    expect((await mira.get<Err>(`${V1}/projects/${projectId}/spec/file?path=missing.md`)).body.error.code).toBe('NOT_FOUND')
    const fileReads = gitlab.requests.filter((r) => r.path.includes('/repository/files/'))
    expect(fileReads.length).toBeGreaterThan(0)
    for (const r of fileReads) expect(r.path).toMatch(/\/repository\/files\/specs\//)
  })

  it('keeps spec content out of search and task context', async () => {
    const task = (await owner.post<ClientContract.TaskResult>(`${V1}/tasks`, { title: 'Build guest checkout', projectId })).body.task
    expect((await owner.get<Contract.Page<Contract.SearchResult>>(`${V1}/search?q=${SECRET_WORD}`)).body.items).toEqual([])
    expect((await readerMcp.ok<{ items: unknown[] }>('search', { q: SECRET_WORD })).items).toEqual([])
    expect(JSON.stringify(await readerMcp.ok('get_task_context', { id: task.id }))).not.toContain(SECRET_WORD)
  })

  it('only reads from GitLab, and never shows or logs the token', async () => {
    expect(gitlab.requests.every((r) => r.method === 'GET')).toBe(true)
    expect(gitlab.requests.filter((r) => r.token !== null).every((r) => r.token === READ_TOKEN || r.token === WRITE_TOKEN)).toBe(true)
    const everything = JSON.stringify([
      (await owner.get(`${V1}/projects/${projectId}/spec-binding`)).body,
      (await owner.get(`${V1}/activity?resourceType=project`)).body,
      (await owner.get(`${V1}/info`)).body,
    ])
    for (const token of [READ_TOKEN, WRITE_TOKEN]) {
      expect(everything).not.toContain(token)
      expect(app.output()).not.toContain(token)
    }
  })

  it('reports GitLab outages without leaking details, and disconnects without touching GitLab', async () => {
    gitlab.failWith = 503
    const down = await mira.get<Err>(`${V1}/projects/${projectId}/spec/files`)
    expect(down.status).toBe(502)
    expect(down.body.error.code).toBe('UPSTREAM_UNAVAILABLE')
    gitlab.failWith = null

    expect((await mira.delete<Err>(`${V1}/projects/${projectId}/spec-binding`)).status).toBe(403)
    const before = gitlab.requests.length
    expect((await owner.delete<Spec.SpecBindingView>(`${V1}/projects/${projectId}/spec-binding`)).body).toMatchObject({ connected: false, binding: null })
    expect(gitlab.requests.length).toBe(before)
    expect((await mira.get<Err>(`${V1}/projects/${projectId}/spec/files`)).body.error.code).toBe('NOT_FOUND')
  })
})
