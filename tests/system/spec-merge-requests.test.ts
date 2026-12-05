import { createHash } from 'node:crypto'
import type * as Contract from '../../src/shared/contracts'
import type * as ClientContract from '../../src/client/client'
import type * as Spec from '../../src/shared/product-spec'
import type * as Workflow from '../../src/shared/workflows'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startApp, type RunningApp } from '../helpers/app'
import { HttpClient, bootstrapOwner, createAgent, inviteHuman, type AgentHandle } from '../helpers/client'
import { startFakeGitLab, type FakeGitLab, type FakeMergeRequest } from '../helpers/gitlab'
import { connectMcp, type McpHandle } from '../helpers/mcp'

const V1 = '/client/v1'
type Err = { error: { code: string; message: string } }
type Linked = { snapshot: Spec.SpecSnapshot; created: boolean }

const READ_TOKEN = 'fake-read-token-0003'
const sha = (c: string) => c.repeat(40)
const MAIN = sha('a')
const SPEC_HEAD = sha('b')
const CODE_PUSH = sha('c')
const SPEC_PUSH = sha('d')
const OVERVIEW_V1 = '# Checkout\n\nPay with a card.\n'
const OVERVIEW_V2 = '# Checkout\n\nPay with a card or a wallet.\n'
const REFUND = '# Refund\n\nWithin 30 days.\n'
const fp = (content: string) => `sha256:${createHash('sha256').update(content).digest('hex')}`

/** Draft MR ↔ spec revision: GitLab confirms the MR and commits; Alice keeps paths and fingerprints only. */
describe('spec merge requests', () => {
  let gitlab: FakeGitLab
  let guestMr: FakeMergeRequest
  let app: RunningApp
  let owner: HttpClient
  let mira: HttpClient
  let miraId: string
  let bob: HttpClient
  let writer: AgentHandle
  let mcp: McpHandle
  let projectId: string
  let runId: string

  beforeAll(async () => {
    guestMr = { title: 'Spec: wallets and refunds', sourceBranch: 'spec/wallets', targetBranch: 'main', baseSha: MAIN, headSha: SPEC_HEAD }
    gitlab = await startFakeGitLab({
      tokens: { [READ_TOKEN]: ['read_api'] },
      refs: { 'acme/checkout': { main: MAIN, 'spec/wallets': SPEC_HEAD } },
      commits: {
        [MAIN]: { 'specs/overview.md': OVERVIEW_V1, 'specs/flows/pay.md': '# Pay\n', 'src/app.ts': 'v1' },
        [SPEC_HEAD]: { 'specs/overview.md': OVERVIEW_V2, 'specs/flows/pay.md': '# Pay\n', 'specs/flows/refund.md': REFUND, 'src/app.ts': 'v1' },
        [CODE_PUSH]: { 'specs/overview.md': OVERVIEW_V2, 'specs/flows/pay.md': '# Pay\n', 'specs/flows/refund.md': REFUND, 'src/app.ts': 'v2' },
        [SPEC_PUSH]: { 'specs/overview.md': '# Checkout\n\nWallets only.\n', 'specs/flows/pay.md': '# Pay\n', 'specs/flows/refund.md': REFUND, 'src/app.ts': 'v2' },
      },
      mergeRequests: {
        'acme/checkout': {
          4: guestMr,
          5: { title: 'Release fix', sourceBranch: 'spec/wallets', targetBranch: 'release', baseSha: MAIN, headSha: SPEC_HEAD },
          6: { title: 'From a fork', sourceBranch: 'spec/wallets', targetBranch: 'main', sameProject: false, baseSha: MAIN, headSha: SPEC_HEAD },
          7: { title: 'Merged already', state: 'merged', sourceBranch: 'spec/wallets', targetBranch: 'main', baseSha: MAIN, headSha: SPEC_HEAD },
        },
      },
    })
    app = await startApp({ env: { ALICE_GITLAB_URL: gitlab.url, ALICE_GITLAB_TOKEN_SPEC: READ_TOKEN } })
    owner = await bootstrapOwner(app)
    mira = await inviteHuman(owner, 'mira', 'Mira Analyst')
    miraId = (await mira.get<{ actor: Contract.PublicActor }>(`${V1}/auth/me`)).body.actor.id
    bob = await inviteHuman(owner, 'bob', 'Bob Builder')
    writer = await createAgent(owner, 'Spec Writer')
    mcp = await connectMcp(app.url, writer.token)
    projectId = (await owner.post<ClientContract.ProjectResult>(`${V1}/projects`, { name: 'Checkout' })).body.project.id
    await owner.put(`${V1}/projects/${projectId}/spec-binding`, { gitlabProject: 'acme/checkout', specPath: 'specs', defaultBranch: 'main', credential: 'spec', readerIds: [miraId, writer.id] })

    const base = { position: { x: 0, y: 0 }, assigneeId: null, skill: null, evidence: [], approverIds: [] }
    const template = (await owner.post<{ template: Workflow.WorkflowTemplate }>(`${V1}/projects/${projectId}/workflow-templates`, { name: 'Feature delivery' })).body.template
    await owner.put(`${V1}/workflow-templates/${template.id}/draft`, {
      baseRevision: template.draftRevision,
      graph: {
        nodes: [
          { ...base, id: 'start', kind: 'start', title: 'Start' },
          { ...base, id: 'spec', kind: 'step', title: 'Write the spec', assigneeId: writer.id },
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
    await owner.post(`${V1}/workflow-templates/${template.id}/publish`, { draftRevision: template.draftRevision + 1 })
    const task = (await owner.post<ClientContract.TaskResult>(`${V1}/tasks`, { title: 'Wallet checkout', projectId, status: 'ready' })).body.task
    runId = (await owner.post<{ run: Workflow.WorkflowRun }>(`${V1}/workflow-templates/${template.id}/runs`, { taskId: task.id })).body.run.id
  })
  afterAll(async () => {
    await mcp?.close()
    await app?.stop()
    await gitlab?.close()
  })

  const url = () => `${V1}/workflow-runs/${runId}/spec-snapshots`

  it('records the merge request, its exact commits and the spec files’ fingerprints, once per head', async () => {
    expect((await owner.get<Contract.ServerInfo>(`${V1}/info`)).body.capabilities).toContain('spec-merge-requests')
    const linked = await mira.post<Linked>(url(), { mergeRequestIid: 4 })
    expect(linked.status).toBe(201)
    const s = linked.body.snapshot
    expect(s).toMatchObject({
      runId,
      baseSha: MAIN,
      headSha: SPEC_HEAD,
      createdBy: { id: miraId },
      mergeRequest: { iid: 4, title: 'Spec: wallets and refunds', draft: true, state: 'opened', sourceBranch: 'spec/wallets', targetBranch: 'main' },
    })
    // เฉพาะไฟล์ในโฟลเดอร์สเปก (src/app.ts ไม่นับ) path สัมพัทธ์กับโฟลเดอร์ และ fingerprint ก่อน/หลัง
    expect(s.files).toEqual([
      { path: 'flows/refund.md', previousPath: null, change: 'added', before: null, after: fp(REFUND) },
      { path: 'overview.md', previousPath: null, change: 'modified', before: fp(OVERVIEW_V1), after: fp(OVERVIEW_V2) },
    ])

    const again = await mira.post<Linked>(url(), { mergeRequestIid: 4 })
    expect(again.status).toBe(200)
    expect(again.body).toMatchObject({ created: false, snapshot: { id: s.id } })
    expect((await mira.get<{ items: Spec.SpecSnapshot[] }>(url())).body.items).toHaveLength(1)

    // activity เห็นได้ทั้ง workspace: บอก MR และ commit แต่ไม่บอก path หรือเนื้อหา
    const activity = (await bob.get<Contract.Page<Contract.ActivityEvent>>(`${V1}/activity?resourceType=workflow_run`)).body.items
    const event = activity.find((e) => e.verb === 'workflow_run.spec_linked')!
    expect(event.data).toMatchObject({ mergeRequestIid: 4, headSha: SPEC_HEAD, specFiles: 2 })
    expect(JSON.stringify(event)).not.toContain('overview.md')
  })

  it('shows the spec diff from GitLab between the pinned commits, to readers only', async () => {
    const [snap] = (await mira.get<{ items: Spec.SpecSnapshot[] }>(url())).body.items
    const diff = (await mira.get<{ diff: Spec.SpecDiff }>(`${url()}/${snap.id}/diff`)).body.diff
    expect(diff).toMatchObject({ snapshotId: snap.id, baseSha: MAIN, headSha: SPEC_HEAD })
    expect(diff.files.map((f) => [f.path, f.change])).toEqual([
      ['flows/refund.md', 'added'],
      ['overview.md', 'modified'],
    ])
    expect(diff.files[0].diff).toContain('+# Refund')

    // agent ที่เป็นผู้อ่านใช้ผ่าน MCP ได้ ส่วนคนอื่นถูกปฏิเสธทุกทาง
    expect((await mcp.ok<{ items: Spec.SpecSnapshot[] }>('list_spec_snapshots', { runId })).items[0].id).toBe(snap.id)
    expect((await mcp.ok<{ diff: Spec.SpecDiff }>('get_spec_diff', { runId, snapshotId: snap.id })).diff.files).toHaveLength(2)
    expect((await bob.get<Err>(url())).status).toBe(403)
    expect((await bob.get<Err>(`${url()}/${snap.id}/diff`)).status).toBe(403)
    expect((await bob.get<Err>(`${url()}/${snap.id}/check`)).status).toBe(403)
    expect((await bob.post<Err>(url(), { mergeRequestIid: 4 })).status).toBe(403)
  })

  it('keeps a review current when only code changes, and flags spec changes or an unreachable GitLab', async () => {
    const [snap] = (await mira.get<{ items: Spec.SpecSnapshot[] }>(url())).body.items
    const check = async () => (await mira.get<{ check: Spec.SpecSnapshotCheck }>(`${url()}/${snap.id}/check`)).body.check
    expect(await check()).toMatchObject({ status: 'current', headSha: SPEC_HEAD, changedPaths: [] })

    guestMr.headSha = CODE_PUSH
    expect(await check()).toMatchObject({ status: 'current', headSha: CODE_PUSH, changedPaths: [] })

    guestMr.headSha = SPEC_PUSH
    expect(await check()).toMatchObject({ status: 'changed', headSha: SPEC_PUSH, changedPaths: ['overview.md'] })

    gitlab.failWith = 503
    expect(await check()).toMatchObject({ status: 'unverifiable', headSha: null })
    gitlab.failWith = null

    // ลิงก์ head ใหม่: เก็บ snapshot เดิมไว้เป็นประวัติ ผ่าน MCP โดย agent ที่เขียนสเปก
    const relinked = await mcp.ok<Linked>('link_spec_merge_request', { runId, mergeRequestIid: 4 })
    expect(relinked).toMatchObject({ created: true, snapshot: { headSha: SPEC_PUSH, createdBy: { id: writer.id } } })
    expect((await mira.get<{ items: Spec.SpecSnapshot[] }>(url())).body.items.map((s) => s.headSha)).toEqual([SPEC_PUSH, SPEC_HEAD])
  })

  it('refuses merge requests GitLab cannot vouch for as this spec’s review', async () => {
    expect((await mira.post<Err>(url(), { mergeRequestIid: 5 })).body.error.code).toBe('VALIDATION_ERROR')
    expect((await mira.post<Err>(url(), { mergeRequestIid: 6 })).body.error.code).toBe('VALIDATION_ERROR')
    expect((await mira.post<Err>(url(), { mergeRequestIid: 7 })).body.error.code).toBe('INVALID_STATE')
    expect((await mira.post<Err>(url(), { mergeRequestIid: 99 })).body.error.code).toBe('NOT_FOUND')
    expect((await mira.post<Err>(url(), { mergeRequestIid: 0 })).body.error.code).toBe('VALIDATION_ERROR')
    expect((await mira.post<Err>(`${V1}/workflow-runs/wfr_missing/spec-snapshots`, { mergeRequestIid: 4 })).status).toBe(404)
    expect(gitlab.requests.every((r) => r.method === 'GET')).toBe(true)
    expect(app.output()).not.toContain(READ_TOKEN)
  })
})
