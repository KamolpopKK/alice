import type * as z from 'zod'
import type { ActorRef } from '../../shared/contracts'
import { AliceError } from '../../shared/errors'
import type { SpecBinding, SpecBindingView, SpecBranchStatus, SpecFileContent, SpecTree, listSpecFilesInput, readSpecFileInput, setSpecBindingInput, specBranchInput } from '../../shared/product-spec'
import type { AppContext } from '../context'
import type { DB } from '../db/database'
import { GitLabReader } from '../gitlab'
import { mutate } from './activity'
import { findActorRow, requireOwner, type Actor } from './actors'
import { findProjectRow } from './projects'
import { actorCols, actorRefFrom } from './sql'

interface BindingRow {
  project_id: string
  gitlab_project: string
  spec_path: string
  default_branch: string
  credential: string
  updated_at: string
  [key: string]: unknown
}

function findBinding(db: DB, workspaceId: string, projectId: string): BindingRow | undefined {
  return db
    .prepare(`SELECT b.*, ${actorCols('ub', 'updated_by')} FROM project_spec_bindings b LEFT JOIN actors ub ON ub.id = b.updated_by WHERE b.project_id = ? AND b.workspace_id = ?`)
    .get(projectId, workspaceId) as BindingRow | undefined
}

function readerRefs(db: DB, projectId: string): ActorRef[] {
  return (
    db
      .prepare(`SELECT ${actorCols('a', 'reader')} FROM project_spec_readers r JOIN actors a ON a.id = r.actor_id WHERE r.project_id = ? ORDER BY a.display_name COLLATE NOCASE, a.id`)
      .all(projectId) as Array<Record<string, unknown>>
  ).map((r) => actorRefFrom(r, 'reader')!)
}

function isReader(db: DB, actor: Actor, projectId: string): boolean {
  if (actor.isOwner) return true
  return db.prepare('SELECT 1 FROM project_spec_readers WHERE project_id = ? AND actor_id = ?').get(projectId, actor.id) !== undefined
}

function toBinding(db: DB, r: BindingRow): SpecBinding {
  return {
    projectId: r.project_id,
    gitlabProject: r.gitlab_project,
    specPath: r.spec_path,
    defaultBranch: r.default_branch,
    credential: r.credential,
    readers: readerRefs(db, r.project_id),
    updatedAt: r.updated_at,
    updatedBy: actorRefFrom(r, 'updated_by'),
  }
}

function requireProject(ctx: AppContext, projectId: string): void {
  if (!findProjectRow(ctx.db, ctx.workspaceId, projectId)) throw new AliceError('NOT_FOUND', `Project ${projectId} not found`)
}

function reader(ctx: AppContext, credential: string): GitLabReader {
  if (!ctx.config.gitlab) throw new AliceError('INVALID_STATE', 'GitLab is not configured on this server (ALICE_GITLAB_URL)')
  return new GitLabReader(ctx.config.gitlab, credential)
}

/** Everyone sees whether a spec is connected; only readers see where it lives. */
export function getSpecBinding(ctx: AppContext, actor: Actor, projectId: string): SpecBindingView {
  requireProject(ctx, projectId)
  const row = findBinding(ctx.db, ctx.workspaceId, projectId)
  const canRead = !!row && isReader(ctx.db, actor, projectId)
  return {
    binding: row && canRead ? toBinding(ctx.db, row) : null,
    connected: !!row,
    canRead,
    canManage: actor.isOwner,
    credentials: actor.isOwner ? (ctx.config.gitlab?.credentials ?? []) : [],
  }
}

/**
 * Owner only: connects (or reconnects) the project's spec. GitLab must confirm the credential is
 * read-only and that the project, branch and folder exist before anything is saved.
 */
export async function setSpecBinding(ctx: AppContext, actor: Actor, projectId: string, input: z.infer<typeof setSpecBindingInput>): Promise<SpecBindingView> {
  requireOwner(actor)
  const project = findProjectRow(ctx.db, ctx.workspaceId, projectId)
  if (!project) throw new AliceError('NOT_FOUND', `Project ${projectId} not found`)
  if (project.archived_at) throw new AliceError('INVALID_STATE', 'Restore the project before connecting its spec')
  const credential = input.credential.toLowerCase()
  const gitlab = reader(ctx, credential)
  await gitlab.requireReadOnly()
  await gitlab.project(input.gitlabProject)
  const sha = await gitlab.commitSha(input.gitlabProject, input.defaultBranch)
  const entries = await gitlab.tree(input.gitlabProject, sha, input.specPath)
  if (!entries.some((e) => e.type === 'blob')) throw new AliceError('VALIDATION_ERROR', `The folder “${input.specPath}” has no files on ${input.defaultBranch}`)

  mutate(ctx, actor, (m) => {
    const wanted = [...new Set(input.readerIds)]
    for (const id of wanted) {
      const row = findActorRow(m.db, id)
      if (!row || row.workspace_id !== m.workspaceId) throw new AliceError('NOT_FOUND', `Actor ${id} not found`)
      if (row.deactivated_at) throw new AliceError('INVALID_STATE', `${row.display_name} is deactivated`)
    }
    const existed = findBinding(m.db, m.workspaceId, projectId) !== undefined
    m.db
      .prepare(
        `INSERT INTO project_spec_bindings (project_id, workspace_id, gitlab_project, spec_path, default_branch, credential, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET gitlab_project = excluded.gitlab_project, spec_path = excluded.spec_path,
           default_branch = excluded.default_branch, credential = excluded.credential, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      )
      .run(projectId, m.workspaceId, input.gitlabProject, input.specPath, input.defaultBranch, credential, actor.id, m.now)
    // run ที่ค้างอยู่ตอนต่อสเปกจะอยู่ใต้ด่านต่อไป แม้ภายหลังจะตัดการเชื่อมต่อ
    m.db.prepare(`UPDATE workflow_runs SET spec_gated = 1 WHERE project_id = ? AND status = 'active'`).run(projectId)
    const current = (m.db.prepare('SELECT actor_id FROM project_spec_readers WHERE project_id = ?').all(projectId) as Array<{ actor_id: string }>).map((r) => r.actor_id)
    const added = wanted.filter((a) => !current.includes(a))
    const removed = current.filter((a) => !wanted.includes(a))
    for (const a of removed) m.db.prepare('DELETE FROM project_spec_readers WHERE project_id = ? AND actor_id = ?').run(projectId, a)
    for (const a of added) m.db.prepare('INSERT INTO project_spec_readers (project_id, actor_id) VALUES (?, ?)').run(projectId, a)
    m.record({
      verb: existed ? 'project.spec_updated' : 'project.spec_connected',
      resource: { type: 'project', id: projectId },
      data: { gitlabProject: input.gitlabProject, specPath: input.specPath, defaultBranch: input.defaultBranch, credential, readersAdded: added, readersRemoved: removed },
    })
  })
  return getSpecBinding(ctx, actor, projectId)
}

/** Owner only: disconnects the spec. Nothing is changed on GitLab. */
export function removeSpecBinding(ctx: AppContext, actor: Actor, projectId: string): SpecBindingView {
  requireOwner(actor)
  requireProject(ctx, projectId)
  mutate(ctx, actor, (m) => {
    if (!findBinding(m.db, m.workspaceId, projectId)) throw new AliceError('NOT_FOUND', 'No Product Spec is connected to this project')
    m.db.prepare('DELETE FROM project_spec_readers WHERE project_id = ?').run(projectId)
    m.db.prepare('DELETE FROM project_spec_bindings WHERE project_id = ?').run(projectId)
    m.record({ verb: 'project.spec_disconnected', resource: { type: 'project', id: projectId } })
  })
  return getSpecBinding(ctx, actor, projectId)
}

/** The binding, after checking the actor may read it. Every read path goes through here. */
function readableBinding(ctx: AppContext, actor: Actor, projectId: string): BindingRow {
  requireProject(ctx, projectId)
  const row = findBinding(ctx.db, ctx.workspaceId, projectId)
  if (!row) throw new AliceError('NOT_FOUND', 'No Product Spec is connected to this project')
  if (!isReader(ctx.db, actor, projectId)) throw new AliceError('FORBIDDEN', 'You are not allowed to read this project’s spec; ask the workspace owner')
  return row
}

/** A reader's view of the project's spec source: where it lives and a checked read-only GitLab reader. */
export async function openSpecSource(ctx: AppContext, actor: Actor, projectId: string): Promise<{ gitlabProject: string; specPath: string; defaultBranch: string; gitlab: GitLabReader }> {
  const row = readableBinding(ctx, actor, projectId)
  const gitlab = reader(ctx, row.credential)
  await gitlab.requireReadOnly()
  return { gitlabProject: row.gitlab_project, specPath: row.spec_path, defaultBranch: row.default_branch, gitlab }
}

/** Whether the actor may read the project's spec (false when none is connected). */
export function canReadSpec(ctx: AppContext, actor: Actor, projectId: string): boolean {
  return findBinding(ctx.db, ctx.workspaceId, projectId) !== undefined && isReader(ctx.db, actor, projectId)
}

async function open(ctx: AppContext, actor: Actor, projectId: string, ref: string | undefined) {
  const row = readableBinding(ctx, actor, projectId)
  const gitlab = reader(ctx, row.credential)
  await gitlab.requireReadOnly()
  const wanted = ref ?? row.default_branch
  const commitSha = await gitlab.commitSha(row.gitlab_project, wanted)
  return { row, gitlab, ref: wanted, commitSha }
}

/** Files in the spec folder at a branch, tag or commit (the default branch when none is given). */
export async function listSpecFiles(ctx: AppContext, actor: Actor, projectId: string, input: z.infer<typeof listSpecFilesInput>): Promise<SpecTree> {
  const { row, gitlab, ref, commitSha } = await open(ctx, actor, projectId, input.ref)
  const prefix = `${row.spec_path}/`
  const files = (await gitlab.tree(row.gitlab_project, commitSha, row.spec_path))
    .filter((e) => e.type === 'blob' && e.path.startsWith(prefix))
    .map((e) => ({ path: e.path.slice(prefix.length) }))
    .sort((a, b) => a.path.localeCompare(b.path))
  return { ref, commitSha, files }
}

/** One file of the spec folder; the path is relative to that folder and can never leave it. */
export async function readSpecFile(ctx: AppContext, actor: Actor, projectId: string, input: z.infer<typeof readSpecFileInput>): Promise<SpecFileContent> {
  const { row, gitlab, ref, commitSha } = await open(ctx, actor, projectId, input.ref)
  const content = await gitlab.file(row.gitlab_project, commitSha, `${row.spec_path}/${input.path}`)
  return { path: input.path, ref, commitSha, content }
}

/**
 * A branch of the spec repository as GitLab reports it now, for Desktop's checkout status: only the
 * branch name comes in, never a local path or unpublished content.
 */
export async function specBranchStatus(ctx: AppContext, actor: Actor, projectId: string, input: z.infer<typeof specBranchInput>): Promise<SpecBranchStatus> {
  const { gitlabProject, gitlab } = await openSpecSource(ctx, actor, projectId)
  const [headSha, mrs] = await Promise.all([gitlab.branchHead(gitlabProject, input.branch), gitlab.openMergeRequestsFrom(gitlabProject, input.branch)])
  return {
    gitlabProject,
    branch: input.branch,
    headSha,
    mergeRequests: mrs.map((mr) => ({ iid: mr.iid, title: mr.title, webUrl: mr.webUrl, draft: mr.draft, state: mr.state, sourceBranch: mr.sourceBranch, targetBranch: mr.targetBranch })),
  }
}
