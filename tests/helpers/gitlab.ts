import http from 'node:http'
import type { AddressInfo } from 'node:net'

export interface FakeGitLabRequest {
  method: string
  path: string
  token: string | null
}

export interface FakeGitLab {
  url: string
  requests: FakeGitLabRequest[]
  /** Make every request answer with this status (null: behave normally). */
  failWith: number | null
  close(): Promise<void>
}

/** A commit: its files by full repository path. */
export type FakeCommit = Record<string, string>

export interface FakeMergeRequest {
  title: string
  state?: string
  draft?: boolean
  sourceBranch: string
  targetBranch: string
  /** A fork when false. */
  sameProject?: boolean
  baseSha: string
  headSha: string
  mergeCommitSha?: string
}

export interface FakeGitLabOptions {
  /** project path → IID → merge request (mutable: tests may move the head). */
  mergeRequests?: Record<string, Record<number, FakeMergeRequest>>
  /** Tokens and their scopes. */
  tokens: Record<string, string[]>
  /** project path → ref (branch/tag) → commit sha. */
  refs: Record<string, Record<string, string>>
  commits: Record<string, FakeCommit>
  /** Tree page size, to exercise paging. */
  perPage?: number
}

/**
 * GitLab REST API v4 สำหรับทดสอบ: ตอบเฉพาะ endpoint ที่ Product Spec ใช้ และจดทุก request
 * (method/path/token) ไว้ให้ test ตรวจว่า Alice อ่านอย่างเดียว
 */
export async function startFakeGitLab(options: FakeGitLabOptions): Promise<FakeGitLab> {
  const requests: FakeGitLabRequest[] = []
  const state = { failWith: null as number | null }
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake')
    const token = (req.headers['private-token'] as string | undefined) ?? null
    requests.push({ method: req.method ?? '', path: decodeURIComponent(url.pathname), token })
    const send = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      const text = typeof body === 'string' ? body : JSON.stringify(body)
      res.writeHead(status, { 'content-type': typeof body === 'string' ? 'text/plain' : 'application/json', 'content-length': Buffer.byteLength(text), ...headers })
      res.end(text)
    }
    if (state.failWith) return send(state.failWith, { message: 'failure' })
    if (req.method !== 'GET') return send(405, { message: 'read only' })
    if (!token || !(token in options.tokens)) return send(401, { message: '401 Unauthorized' })
    const parts = url.pathname.split('/').slice(3) // ['', 'api', 'v4', ...]
    if (parts.join('/') === 'personal_access_tokens/self') return send(200, { id: 1, scopes: options.tokens[token], active: true, revoked: false })
    if (parts[0] !== 'projects' || !parts[1]) return send(404, { message: '404 Not Found' })
    const project = decodeURIComponent(parts[1])
    const refs = options.refs[project]
    if (!refs) return send(404, { message: '404 Project Not Found' })
    const rest = parts.slice(2)
    if (rest.length === 0) return send(200, { id: 7, path_with_namespace: project, default_branch: 'main' })
    const commitFor = (ref: string | null) => (ref ? (refs[ref] ?? (ref in options.commits ? ref : null)) : null)
    if (rest[0] === 'repository' && rest[1] === 'commits' && rest[2]) {
      const sha = commitFor(decodeURIComponent(rest[2]))
      return sha ? send(200, { id: sha }) : send(404, { message: '404 Commit Not Found' })
    }
    if (rest[0] === 'repository' && rest[1] === 'branches' && rest[2]) {
      const name = decodeURIComponent(rest[2])
      return name in refs ? send(200, { name, commit: { id: refs[name] } }) : send(404, { message: '404 Branch Not Found' })
    }
    if (rest[0] === 'merge_requests' && !rest[1]) {
      const source = url.searchParams.get('source_branch')
      const state = url.searchParams.get('state')
      const items = Object.entries(options.mergeRequests?.[project] ?? {})
        .filter(([, mr]) => (!source || mr.sourceBranch === source) && (!state || (mr.state ?? 'opened') === state))
        .map(([iid, mr]) => ({
          iid: Number(iid),
          title: mr.title,
          state: mr.state ?? 'opened',
          draft: mr.draft ?? true,
          web_url: `https://gitlab.example.test/${project}/-/merge_requests/${iid}`,
          source_branch: mr.sourceBranch,
          target_branch: mr.targetBranch,
          source_project_id: mr.sameProject === false ? 99 : 7,
          target_project_id: 7,
        }))
        .reverse()
      return send(200, items)
    }
    if (rest[0] === 'merge_requests' && rest[1]) {
      const mr = options.mergeRequests?.[project]?.[Number(rest[1])]
      if (!mr) return send(404, { message: '404 Not found' })
      return send(200, {
        iid: Number(rest[1]),
        title: mr.title,
        state: mr.state ?? 'opened',
        draft: mr.draft ?? true,
        web_url: `https://gitlab.example.test/${project}/-/merge_requests/${rest[1]}`,
        source_branch: mr.sourceBranch,
        target_branch: mr.targetBranch,
        source_project_id: mr.sameProject === false ? 99 : 7,
        target_project_id: 7,
        sha: mr.headSha,
        merge_commit_sha: mr.mergeCommitSha ?? null,
        diff_refs: { base_sha: mr.baseSha, head_sha: mr.headSha, start_sha: mr.baseSha },
      })
    }
    if (rest[0] === 'repository' && rest[1] === 'compare') {
      const from = options.commits[url.searchParams.get('from') ?? '']
      const to = options.commits[url.searchParams.get('to') ?? '']
      if (!from || !to) return send(404, { message: '404 Not found' })
      const paths = [...new Set([...Object.keys(from), ...Object.keys(to)])].sort()
      const diffs = paths
        .filter((p) => from[p] !== to[p])
        .map((p) => ({
          old_path: p,
          new_path: p,
          new_file: !(p in from),
          deleted_file: !(p in to),
          renamed_file: false,
          diff: `@@ -1 +1 @@\n-${(from[p] ?? '').split('\n')[0]}\n+${(to[p] ?? '').split('\n')[0]}\n`,
        }))
      return send(200, { commits: [], diffs })
    }
    if (rest[0] === 'repository' && rest[1] === 'tree') {
      const sha = commitFor(url.searchParams.get('ref'))
      if (!sha) return send(404, { message: '404 Tree Not Found' })
      const folder = url.searchParams.get('path') ?? ''
      const files = Object.keys(options.commits[sha]).filter((p) => p.startsWith(`${folder}/`)).sort()
      const dirs = [...new Set(files.flatMap((f) => f.split('/').slice(0, -1).map((_, i, a) => a.slice(0, i + 1).join('/'))))].filter((d) => d.startsWith(`${folder}/`))
      const entries = [...dirs.map((p) => ({ path: p, type: 'tree' })), ...files.map((p) => ({ path: p, type: 'blob' }))]
      const perPage = options.perPage ?? 100
      const page = Number(url.searchParams.get('page') ?? '1')
      const slice = entries.slice((page - 1) * perPage, page * perPage)
      const more = page * perPage < entries.length
      return send(200, slice, more ? { 'x-next-page': String(page + 1) } : { 'x-next-page': '' })
    }
    if (rest[0] === 'repository' && rest[1] === 'files' && rest[2] && rest[3] === 'raw') {
      const sha = commitFor(url.searchParams.get('ref'))
      const file = sha ? options.commits[sha][decodeURIComponent(rest[2])] : undefined
      return file === undefined ? send(404, { message: '404 File Not Found' }) : send(200, file)
    }
    return send(404, { message: '404 Not Found' })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    get failWith() {
      return state.failWith
    },
    set failWith(v) {
      state.failWith = v
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}
