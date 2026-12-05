import { AliceError } from '../shared/errors'
import type { GitLabConfig } from './config'

/** Scopes a spec credential may carry: reading only, never anything that writes Git or the API. */
export const READ_ONLY_SCOPES = new Set(['read_api', 'read_repository', 'read_user', 'read_registry'])
const TIMEOUT_MS = 10_000
const SCOPE_CACHE_MS = 60_000
export const MAX_SPEC_FILE_BYTES = 1_000_000
export const MAX_SPEC_TREE_ENTRIES = 2_000

export interface GitLabMergeRequest {
  iid: number
  title: string
  state: string
  draft: boolean
  webUrl: string
  sourceBranch: string
  targetBranch: string
  sameProject: boolean
  baseSha: string
  headSha: string
  mergeCommitSha: string | null
}

export interface GitLabDiff {
  oldPath: string
  newPath: string
  newFile: boolean
  deletedFile: boolean
  renamedFile: boolean
  diff: string
}

export interface GitLabTreeEntry {
  path: string
  type: 'blob' | 'tree' | 'commit'
}

const scopeChecks = new Map<string, { at: number; scopes: string[] }>()

function unavailable(message: string): AliceError {
  return new AliceError('UPSTREAM_UNAVAILABLE', message)
}

/**
 * อ่านจาก GitLab ด้วย token อ่านอย่างเดียว (header PRIVATE-TOKEN)
 * ข้อความ error ไม่มี token และไม่มี response body ของ GitLab
 */
export class GitLabReader {
  private readonly token: string

  constructor(
    private readonly config: GitLabConfig,
    readonly credential: string,
  ) {
    const token = config.token(credential)
    if (!token) throw new AliceError('INVALID_STATE', `GitLab credential “${credential}” is not configured on this server`)
    this.token = token
  }

  private async request(path: string, init: { accept?: string } = {}): Promise<Response> {
    const url = new URL(`api/v4/${path}`, this.config.url.href.endsWith('/') ? this.config.url : new URL(`${this.config.url.href}/`))
    let res: Response
    try {
      res = await fetch(url, { headers: { 'PRIVATE-TOKEN': this.token, accept: init.accept ?? 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) })
    } catch {
      throw unavailable('GitLab could not be reached')
    }
    if (res.ok) return res
    await res.body?.cancel()
    if (res.status === 401) throw unavailable(`GitLab rejected the “${this.credential}” credential`)
    if (res.status === 403 || res.status === 404) throw new AliceError('NOT_FOUND', 'Not found on GitLab, or the credential cannot read it')
    throw unavailable(`GitLab answered with status ${res.status}`)
  }

  private async json<T>(path: string): Promise<T> {
    const res = await this.request(path)
    try {
      return (await res.json()) as T
    } catch {
      throw unavailable('GitLab sent a response that could not be read')
    }
  }

  /** Refuses a credential that can write: every scope must be a read scope, and read_api is required. */
  async requireReadOnly(): Promise<void> {
    const key = `${this.config.url.origin}|${this.credential}`
    const cached = scopeChecks.get(key)
    let scopes = cached && Date.now() - cached.at < SCOPE_CACHE_MS ? cached.scopes : null
    if (!scopes) {
      const self = await this.json<{ scopes?: unknown; active?: unknown; revoked?: unknown }>('personal_access_tokens/self')
      if (self.active === false || self.revoked === true) throw unavailable(`The “${this.credential}” credential is no longer active on GitLab`)
      scopes = Array.isArray(self.scopes) ? self.scopes.filter((s): s is string => typeof s === 'string') : []
      scopeChecks.set(key, { at: Date.now(), scopes })
    }
    const writable = scopes.filter((s) => !READ_ONLY_SCOPES.has(s))
    if (writable.length > 0 || !scopes.includes('read_api')) {
      throw new AliceError('FORBIDDEN', `The “${this.credential}” credential must be read-only with read_api`, { scopes })
    }
  }

  async project(project: string): Promise<{ id: number; pathWithNamespace: string; defaultBranch: string | null }> {
    const p = await this.json<{ id: number; path_with_namespace: string; default_branch?: string | null }>(`projects/${encodeURIComponent(project)}`)
    return { id: p.id, pathWithNamespace: p.path_with_namespace, defaultBranch: p.default_branch ?? null }
  }

  /** The commit a branch, tag or SHA points to now. */
  async commitSha(project: string, ref: string): Promise<string> {
    const c = await this.json<{ id: string }>(`projects/${encodeURIComponent(project)}/repository/commits/${encodeURIComponent(ref)}`)
    if (typeof c.id !== 'string' || !/^[0-9a-f]{40,64}$/.test(c.id)) throw unavailable('GitLab sent a commit without an id')
    return c.id
  }

  /** A merge request as GitLab reports it now, with the exact base and head commits of its diff. */
  async mergeRequest(project: string, iid: number): Promise<GitLabMergeRequest> {
    const mr = await this.json<{
      iid: number
      title: string
      state: string
      draft?: boolean
      work_in_progress?: boolean
      web_url: string
      source_branch: string
      target_branch: string
      source_project_id: number
      target_project_id: number
      sha?: string | null
      merge_commit_sha?: string | null
      squash_commit_sha?: string | null
      diff_refs?: { base_sha?: string | null; head_sha?: string | null } | null
    }>(`projects/${encodeURIComponent(project)}/merge_requests/${iid}`)
    const baseSha = mr.diff_refs?.base_sha
    const headSha = mr.diff_refs?.head_sha ?? mr.sha
    if (!baseSha || !headSha) throw unavailable('GitLab has not prepared this merge request’s diff yet')
    return {
      iid: mr.iid,
      title: mr.title,
      state: mr.state,
      draft: Boolean(mr.draft ?? mr.work_in_progress),
      webUrl: mr.web_url,
      sourceBranch: mr.source_branch,
      targetBranch: mr.target_branch,
      sameProject: mr.source_project_id === mr.target_project_id,
      baseSha,
      headSha,
      mergeCommitSha: mr.merge_commit_sha ?? mr.squash_commit_sha ?? null,
    }
  }

  /** The commit a branch points to now, or null when the branch does not exist on GitLab. */
  async branchHead(project: string, branch: string): Promise<string | null> {
    try {
      const b = await this.json<{ commit?: { id?: string } }>(`projects/${encodeURIComponent(project)}/repository/branches/${encodeURIComponent(branch)}`)
      const id = b.commit?.id
      if (typeof id !== 'string' || !/^[0-9a-f]{40,64}$/.test(id)) throw unavailable('GitLab sent a branch without a commit')
      return id
    } catch (e) {
      if (e instanceof AliceError && e.code === 'NOT_FOUND') return null
      throw e
    }
  }

  /** Open merge requests from a branch of this project (forks excluded), newest first. */
  async openMergeRequestsFrom(project: string, sourceBranch: string): Promise<Omit<GitLabMergeRequest, 'baseSha' | 'headSha' | 'mergeCommitSha'>[]> {
    const q = new URLSearchParams({ source_branch: sourceBranch, state: 'opened', order_by: 'created_at', sort: 'desc', per_page: '20' })
    const list = await this.json<unknown>(`projects/${encodeURIComponent(project)}/merge_requests?${q}`)
    if (!Array.isArray(list)) throw unavailable('GitLab sent a merge request list that could not be read')
    return (
      list as Array<{
        iid: number
        title: string
        state: string
        draft?: boolean
        work_in_progress?: boolean
        web_url: string
        source_branch: string
        target_branch: string
        source_project_id: number
        target_project_id: number
      }>
    )
      .filter((mr) => mr.source_branch === sourceBranch && mr.source_project_id === mr.target_project_id)
      .map((mr) => ({
        iid: mr.iid,
        title: mr.title,
        state: mr.state,
        draft: Boolean(mr.draft ?? mr.work_in_progress),
        webUrl: mr.web_url,
        sourceBranch: mr.source_branch,
        targetBranch: mr.target_branch,
        sameProject: true,
      }))
  }

  /** The direct diff between two commits. */
  async compare(project: string, from: string, to: string): Promise<GitLabDiff[]> {
    const q = new URLSearchParams({ from, to, straight: 'true' })
    const res = await this.json<{ diffs?: Array<{ old_path: string; new_path: string; new_file: boolean; deleted_file: boolean; renamed_file: boolean; diff: string }> }>(
      `projects/${encodeURIComponent(project)}/repository/compare?${q}`,
    )
    if (!Array.isArray(res.diffs)) throw unavailable('GitLab sent a comparison that could not be read')
    return res.diffs.map((d) => ({ oldPath: d.old_path, newPath: d.new_path, newFile: d.new_file, deletedFile: d.deleted_file, renamedFile: d.renamed_file, diff: d.diff ?? '' }))
  }

  /** Every entry under a folder at one commit, paging until done. */
  async tree(project: string, sha: string, folder: string): Promise<GitLabTreeEntry[]> {
    const out: GitLabTreeEntry[] = []
    for (let page = 1; ; page++) {
      const q = new URLSearchParams({ ref: sha, path: folder, recursive: 'true', per_page: '100', page: String(page) })
      const res = await this.request(`projects/${encodeURIComponent(project)}/repository/tree?${q}`)
      const items = (await res.json().catch(() => null)) as Array<{ path: string; type: GitLabTreeEntry['type'] }> | null
      if (!Array.isArray(items)) throw unavailable('GitLab sent a folder listing that could not be read')
      out.push(...items.map((i) => ({ path: i.path, type: i.type })))
      if (out.length > MAX_SPEC_TREE_ENTRIES) throw new AliceError('PAYLOAD_TOO_LARGE', `The spec folder has more than ${MAX_SPEC_TREE_ENTRIES} entries`)
      const next = res.headers.get('x-next-page')
      if (!next || items.length === 0) return out
    }
  }

  /** One file's text at one commit, refused when larger than the limit. */
  async file(project: string, sha: string, filePath: string): Promise<string> {
    const q = new URLSearchParams({ ref: sha })
    const res = await this.request(`projects/${encodeURIComponent(project)}/repository/files/${encodeURIComponent(filePath)}/raw?${q}`, { accept: '*/*' })
    const declared = Number(res.headers.get('content-length') ?? '0')
    if (declared > MAX_SPEC_FILE_BYTES) {
      await res.body?.cancel()
      throw new AliceError('PAYLOAD_TOO_LARGE', `The file is larger than ${MAX_SPEC_FILE_BYTES} bytes`)
    }
    const bytes = new Uint8Array(await res.arrayBuffer())
    if (bytes.byteLength > MAX_SPEC_FILE_BYTES) throw new AliceError('PAYLOAD_TOO_LARGE', `The file is larger than ${MAX_SPEC_FILE_BYTES} bytes`)
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      throw new AliceError('VALIDATION_ERROR', 'Only text files can be read')
    }
  }
}
