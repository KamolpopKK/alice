import { createHash } from 'node:crypto'
import { AliceError } from '../../shared/errors'
import type { SpecDiff, SpecDiffFile, SpecFileChange, SpecSnapshot, SpecSnapshotCheck, SpecSnapshotFile } from '../../shared/product-spec'
import type { AppContext } from '../context'
import type { DB } from '../db/database'
import type { GitLabDiff, GitLabReader } from '../gitlab'
import { newId } from '../ids'
import { mutate } from './activity'
import type { Actor } from './actors'
import { openSpecSource } from './product-spec'
import { actorCols, actorRefFrom } from './sql'
import { requireReReviewIfSpecChanged } from './workflow-gate'

interface SnapshotRow {
  id: string
  run_id: string
  mr_iid: number
  mr_title: string
  mr_url: string
  mr_draft: number
  mr_state: string
  source_branch: string
  target_branch: string
  base_sha: string
  head_sha: string
  files: string
  created_at: string
  [key: string]: unknown
}

const SNAPSHOT_SELECT = `SELECT s.*, ${actorCols('cb', 'created_by')} FROM workflow_run_spec_snapshots s LEFT JOIN actors cb ON cb.id = s.created_by`

const toSnapshot = (r: SnapshotRow): SpecSnapshot => ({
  id: r.id,
  runId: r.run_id,
  mergeRequest: { iid: r.mr_iid, title: r.mr_title, webUrl: r.mr_url, draft: r.mr_draft === 1, state: r.mr_state, sourceBranch: r.source_branch, targetBranch: r.target_branch },
  baseSha: r.base_sha,
  headSha: r.head_sha,
  files: JSON.parse(r.files) as SpecSnapshotFile[],
  createdAt: r.created_at,
  createdBy: actorRefFrom(r, 'created_by'),
})

function findRun(db: DB, workspaceId: string, id: string): { id: string; project_id: string; status: string } {
  const row = db.prepare('SELECT id, project_id, status FROM workflow_runs WHERE id = ? AND workspace_id = ?').get(id, workspaceId) as
    | { id: string; project_id: string; status: string }
    | undefined
  if (!row) throw new AliceError('NOT_FOUND', `Workflow run ${id} not found`)
  return row
}

function findSnapshot(db: DB, workspaceId: string, runId: string, id: string): SnapshotRow {
  const row = db.prepare(`${SNAPSHOT_SELECT} WHERE s.id = ? AND s.run_id = ? AND s.workspace_id = ?`).get(id, runId, workspaceId) as SnapshotRow | undefined
  if (!row) throw new AliceError('NOT_FOUND', `Spec snapshot ${id} not found`)
  return row
}

const fingerprint = (content: string) => `sha256:${createHash('sha256').update(content, 'utf8').digest('hex')}`

/** Diffs that touch the spec folder, with paths relative to it. */
function specDiffs(diffs: GitLabDiff[], specPath: string): Array<GitLabDiff & { path: string; previousPath: string | null; change: SpecFileChange }> {
  const prefix = `${specPath}/`
  const inside = (p: string) => p.startsWith(prefix)
  return diffs
    .filter((d) => inside(d.newPath) || inside(d.oldPath))
    .map((d) => {
      const change: SpecFileChange = d.newFile ? 'added' : d.deletedFile ? 'deleted' : d.renamedFile ? 'renamed' : 'modified'
      const path = (change === 'deleted' ? d.oldPath : d.newPath).slice(prefix.length)
      const previousPath = change === 'renamed' && inside(d.oldPath) ? d.oldPath.slice(prefix.length) : null
      // ไฟล์ที่ย้ายออกจากโฟลเดอร์สเปกนับเป็นการลบ ส่วนที่ย้ายเข้ามานับเป็นไฟล์ใหม่
      if (change === 'renamed' && !inside(d.newPath)) return { ...d, path: d.oldPath.slice(prefix.length), previousPath: null, change: 'deleted' as const }
      if (change === 'renamed' && !inside(d.oldPath)) return { ...d, path, previousPath: null, change: 'added' as const }
      return { ...d, path, previousPath, change }
    })
    .sort((a, b) => a.path.localeCompare(b.path))
}

/** Path and before/after fingerprints of every spec file changed between two commits. */
async function fingerprints(gitlab: GitLabReader, gitlabProject: string, specPath: string, baseSha: string, headSha: string): Promise<SpecSnapshotFile[]> {
  const changed = specDiffs(await gitlab.compare(gitlabProject, baseSha, headSha), specPath)
  const files: SpecSnapshotFile[] = []
  for (const d of changed) {
    const beforePath = d.change === 'added' ? null : `${specPath}/${d.previousPath ?? d.path}`
    const afterPath = d.change === 'deleted' ? null : `${specPath}/${d.path}`
    files.push({
      path: d.path,
      previousPath: d.previousPath,
      change: d.change,
      before: beforePath ? fingerprint(await gitlab.file(gitlabProject, baseSha, beforePath)) : null,
      after: afterPath ? fingerprint(await gitlab.file(gitlabProject, headSha, afterPath)) : null,
    })
  }
  return files
}

/** Spec revisions recorded for a run, newest first. Spec readers only. */
export async function listSpecSnapshots(ctx: AppContext, actor: Actor, runId: string): Promise<SpecSnapshot[]> {
  const run = findRun(ctx.db, ctx.workspaceId, runId)
  requireReader(ctx, actor, run.project_id)
  return (ctx.db.prepare(`${SNAPSHOT_SELECT} WHERE s.run_id = ? AND s.workspace_id = ? ORDER BY s.created_at DESC, s.rowid DESC`).all(runId, ctx.workspaceId) as SnapshotRow[]).map(toSnapshot)
}

function requireReader(ctx: AppContext, actor: Actor, projectId: string): void {
  const row = ctx.db.prepare('SELECT 1 FROM project_spec_bindings WHERE project_id = ? AND workspace_id = ?').get(projectId, ctx.workspaceId)
  if (!row) throw new AliceError('NOT_FOUND', 'No Product Spec is connected to this project')
  if (!actor.isOwner && !ctx.db.prepare('SELECT 1 FROM project_spec_readers WHERE project_id = ? AND actor_id = ?').get(projectId, actor.id)) {
    throw new AliceError('FORBIDDEN', 'You are not allowed to read this project’s spec; ask the workspace owner')
  }
}

/**
 * Links a merge request of the project's spec repository to a run. GitLab confirms the merge request, its
 * branches and exact commits; Alice keeps only paths and fingerprints of the spec files it changes.
 * The same merge request at the same head commit is recorded once.
 */
export async function linkSpecMergeRequest(ctx: AppContext, actor: Actor, runId: string, iid: number): Promise<{ snapshot: SpecSnapshot; created: boolean }> {
  const run = findRun(ctx.db, ctx.workspaceId, runId)
  if (run.status !== 'active') throw new AliceError('INVALID_STATE', 'Only an active workflow run can take a merge request')
  const source = await openSpecSource(ctx, actor, run.project_id)
  const mr = await source.gitlab.mergeRequest(source.gitlabProject, iid)
  if (!mr.sameProject) throw new AliceError('VALIDATION_ERROR', 'The merge request must come from a branch of the spec repository itself, not a fork')
  if (mr.state !== 'opened') throw new AliceError('INVALID_STATE', `Merge request !${iid} is ${mr.state}; link an open merge request`)
  if (mr.targetBranch !== source.defaultBranch) {
    throw new AliceError('VALIDATION_ERROR', `Merge request !${iid} targets ${mr.targetBranch}, but the spec lives on ${source.defaultBranch}`)
  }
  const existing = ctx.db.prepare(`${SNAPSHOT_SELECT} WHERE s.run_id = ? AND s.mr_iid = ? AND s.head_sha = ?`).get(runId, iid, mr.headSha) as SnapshotRow | undefined
  if (existing) return { snapshot: toSnapshot(existing), created: false }
  const files = await fingerprints(source.gitlab, source.gitlabProject, source.specPath, mr.baseSha, mr.headSha)

  const id = newId('sps')
  const created = mutate(ctx, actor, (m) => {
    const again = m.db.prepare('SELECT id FROM workflow_run_spec_snapshots WHERE run_id = ? AND mr_iid = ? AND head_sha = ?').get(runId, iid, mr.headSha) as { id: string } | undefined
    if (again) return again.id
    if ((m.db.prepare('SELECT status FROM workflow_runs WHERE id = ?').get(runId) as { status: string }).status !== 'active') {
      throw new AliceError('INVALID_STATE', 'Only an active workflow run can take a merge request')
    }
    m.db
      .prepare(
        `INSERT INTO workflow_run_spec_snapshots (id, workspace_id, run_id, mr_iid, mr_title, mr_url, mr_draft, mr_state, source_branch, target_branch, base_sha, head_sha, files, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, m.workspaceId, runId, iid, mr.title, mr.webUrl, mr.draft ? 1 : 0, mr.state, mr.sourceBranch, mr.targetBranch, mr.baseSha, mr.headSha, JSON.stringify(files), actor.id, m.now)
    // activity เห็นได้ทั้ง workspace: ไม่ใส่ path หรือเนื้อหาสเปก
    m.record({ verb: 'workflow_run.spec_linked', resource: { type: 'workflow_run', id: runId }, data: { snapshotId: id, mergeRequestIid: iid, baseSha: mr.baseSha, headSha: mr.headSha, specFiles: files.length } })
    // สเปกต่างจาก revision ที่อนุมัติไปแล้ว: เปิดขั้นรีวิวใหม่ งานขั้นถัดไปยังอยู่แต่ส่งต่อไม่ได้จนกว่าจะอนุมัติใหม่
    requireReReviewIfSpecChanged(m, actor, runId, files)
    return id
  }).value
  return { snapshot: toSnapshot(findSnapshot(ctx.db, ctx.workspaceId, runId, created)), created: created === id }
}

/** The spec diff the snapshot recorded, read live from GitLab between its pinned commits; never stored. */
export async function getSpecDiff(ctx: AppContext, actor: Actor, runId: string, snapshotId: string): Promise<SpecDiff> {
  const run = findRun(ctx.db, ctx.workspaceId, runId)
  const snap = findSnapshot(ctx.db, ctx.workspaceId, runId, snapshotId)
  const source = await openSpecSource(ctx, actor, run.project_id)
  const files: SpecDiffFile[] = specDiffs(await source.gitlab.compare(source.gitlabProject, snap.base_sha, snap.head_sha), source.specPath).map((d) => ({
    path: d.path,
    previousPath: d.previousPath,
    change: d.change,
    diff: d.diff,
  }))
  return { snapshotId, baseSha: snap.base_sha, headSha: snap.head_sha, files }
}

/**
 * Compares a snapshot with the merge request on GitLab now. A new head that changes only code keeps the
 * snapshot current; any difference in the spec files' fingerprints is `changed`; anything GitLab cannot
 * confirm is `unverifiable` and must never count as current.
 */
export async function checkSpecSnapshot(ctx: AppContext, actor: Actor, runId: string, snapshotId: string): Promise<SpecSnapshotCheck> {
  const run = findRun(ctx.db, ctx.workspaceId, runId)
  const snap = toSnapshot(findSnapshot(ctx.db, ctx.workspaceId, runId, snapshotId))
  const source = await openSpecSource(ctx, actor, run.project_id)
  try {
    const mr = await source.gitlab.mergeRequest(source.gitlabProject, snap.mergeRequest.iid)
    if (mr.headSha === snap.headSha && mr.baseSha === snap.baseSha) return { status: 'current', headSha: mr.headSha, changedPaths: [], message: 'The merge request is at the reviewed commit' }
    const now = await fingerprints(source.gitlab, source.gitlabProject, source.specPath, mr.baseSha, mr.headSha)
    const key = (f: SpecSnapshotFile) => `${f.change}|${f.previousPath ?? ''}|${f.before ?? ''}|${f.after ?? ''}`
    const before = new Map(snap.files.map((f) => [f.path, key(f)]))
    const after = new Map(now.map((f) => [f.path, key(f)]))
    const changedPaths = [...new Set([...before.keys(), ...after.keys()])].filter((p) => before.get(p) !== after.get(p)).sort()
    return changedPaths.length === 0
      ? { status: 'current', headSha: mr.headSha, changedPaths, message: 'Only code changed since the review; the spec is the reviewed revision' }
      : { status: 'changed', headSha: mr.headSha, changedPaths, message: 'The spec changed since the review' }
  } catch (err) {
    if (!(err instanceof AliceError) || err.code === 'INTERNAL_ERROR') throw err
    return { status: 'unverifiable', headSha: null, changedPaths: [], message: `The spec revision could not be verified: ${err.message}` }
  }
}
