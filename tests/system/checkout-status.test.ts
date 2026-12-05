import type * as Contract from '../../src/shared/contracts'
import type * as ClientContract from '../../src/client/client'
import type * as Spec from '../../src/shared/product-spec'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startApp, type RunningApp } from '../helpers/app'
import { HttpClient, bootstrapOwner, inviteHuman } from '../helpers/client'
import { startFakeGitLab, type FakeGitLab } from '../helpers/gitlab'

const V1 = '/client/v1'
type Err = { error: { code: string } }

// token ปลอมสำหรับ fake GitLab เท่านั้น
const READ_TOKEN = 'fake-read-token-0001'
const MAIN = 'a'.repeat(40)
const FEATURE = 'c'.repeat(40)
const PUSHED = 'd'.repeat(40)

/** What Desktop asks the server about a local checkout's branch: GitLab's head and open MRs, read-only. */
describe('checkout status on the server', () => {
  let gitlab: FakeGitLab
  let app: RunningApp
  let owner: HttpClient
  let bob: HttpClient
  let projectId: string

  beforeAll(async () => {
    gitlab = await startFakeGitLab({
      tokens: { [READ_TOKEN]: ['read_api'] },
      refs: { 'acme/checkout': { main: MAIN, 'feature/refund': FEATURE, 'feature/pushed': PUSHED } },
      commits: { [MAIN]: { 'specs/a.md': 'a' }, [FEATURE]: { 'specs/a.md': 'b' }, [PUSHED]: { 'specs/a.md': 'c' } },
      mergeRequests: {
        'acme/checkout': {
          4: { title: 'Refund spec', sourceBranch: 'feature/refund', targetBranch: 'main', baseSha: MAIN, headSha: FEATURE },
          5: { title: 'Old refund attempt', state: 'closed', sourceBranch: 'feature/refund', targetBranch: 'main', baseSha: MAIN, headSha: FEATURE },
          6: { title: 'From a fork', sourceBranch: 'feature/refund', targetBranch: 'main', sameProject: false, baseSha: MAIN, headSha: FEATURE },
        },
      },
    })
    app = await startApp({ env: { ALICE_GITLAB_URL: gitlab.url, ALICE_GITLAB_TOKEN_SPEC: READ_TOKEN } })
    owner = await bootstrapOwner(app)
    bob = await inviteHuman(owner, 'bob', 'Bob Builder')
    projectId = (await owner.post<ClientContract.ProjectResult>(`${V1}/projects`, { name: 'Checkout' })).body.project.id
    const bound = await owner.put(`${V1}/projects/${projectId}/spec-binding`, { gitlabProject: 'acme/checkout', specPath: 'specs', defaultBranch: 'main', credential: 'spec', readerIds: [] })
    expect(bound.status).toBe(200)
  })
  afterAll(async () => {
    await app?.stop()
    await gitlab?.close()
  })

  const branch = (who: HttpClient, name: string) => who.get<{ branch: Spec.SpecBranchStatus } & Err>(`${V1}/projects/${projectId}/spec/branch?branch=${encodeURIComponent(name)}`)

  it('advertises the capability and reports the branch head with its open merge request from this project only', async () => {
    expect((await owner.get<Contract.ServerInfo>(`${V1}/info`)).body.capabilities).toContain('checkout-status')
    const res = await branch(owner, 'feature/refund')
    expect(res.status).toBe(200)
    expect(res.body.branch).toEqual({
      gitlabProject: 'acme/checkout',
      branch: 'feature/refund',
      headSha: FEATURE,
      mergeRequests: [{ iid: 4, title: 'Refund spec', webUrl: 'https://gitlab.example.test/acme/checkout/-/merge_requests/4', draft: true, state: 'opened', sourceBranch: 'feature/refund', targetBranch: 'main' }],
    })
  })

  it('tells pushed-without-MR and not-on-GitLab apart', async () => {
    expect((await branch(owner, 'feature/pushed')).body.branch).toMatchObject({ headSha: PUSHED, mergeRequests: [] })
    expect((await branch(owner, 'feature/local-only')).body.branch).toMatchObject({ headSha: null, mergeRequests: [] })
  })

  it('only reads GitLab, refuses non-readers and bad branch names, and reports GitLab outages as such', async () => {
    expect(gitlab.requests.every((r) => r.method === 'GET')).toBe(true)
    expect((await branch(bob, 'feature/refund')).status).toBe(403)
    expect((await branch(owner, '-x')).body.error.code).toBe('VALIDATION_ERROR')
    expect((await branch(owner, 'a..b')).body.error.code).toBe('VALIDATION_ERROR')
    gitlab.failWith = 503
    try {
      const down = await branch(owner, 'feature/refund')
      expect(down.status).toBe(502)
      expect(down.body.error.code).toBe('UPSTREAM_UNAVAILABLE')
    } finally {
      gitlab.failWith = null
    }
  })
})
