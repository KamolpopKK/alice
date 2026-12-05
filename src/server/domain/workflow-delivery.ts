import { AliceError } from '../../shared/errors'
import type { WorkflowRun } from '../../shared/workflows'
import type { AppContext } from '../context'
import { mutate } from './activity'
import type { Actor } from './actors'
import { openSpecSource } from './product-spec'
import { getWorkflowRun } from './workflow-runs'

/*
 * Delivery is tracked apart from the run's steps: Merged is confirmed by GitLab (the merge request is merged
 * and its merge commit recorded), Live is confirmed by a person after Merged. Neither changes GitLab.
 */

function findRun(ctx: AppContext, runId: string): { id: string; project_id: string; status: string; merged_at: string | null; merged_mr_iid: number | null; live_at: string | null } {
  const row = ctx.db.prepare('SELECT id, project_id, status, merged_at, merged_mr_iid, live_at FROM workflow_runs WHERE id = ? AND workspace_id = ?').get(runId, ctx.workspaceId) as
    | { id: string; project_id: string; status: string; merged_at: string | null; merged_mr_iid: number | null; live_at: string | null }
    | undefined
  if (!row) throw new AliceError('NOT_FOUND', `Workflow run ${runId} not found`)
  return row
}

function requirePerson(actor: Actor): void {
  if (actor.kind !== 'human') throw new AliceError('FORBIDDEN', 'Only people record delivery')
}

/** Records that the work's merge request is merged, after GitLab confirms it. Recording the same one again is a no-op. */
export async function markRunMerged(ctx: AppContext, actor: Actor, runId: string, iid: number): Promise<{ run: WorkflowRun; created: boolean }> {
  requirePerson(actor)
  const run = findRun(ctx, runId)
  if (run.status === 'canceled') throw new AliceError('INVALID_STATE', 'This workflow run was canceled')
  if (run.merged_at) {
    if (run.merged_mr_iid === iid) return { run: getWorkflowRun(ctx, runId), created: false }
    throw new AliceError('INVALID_STATE', `This work is already recorded as merged with !${run.merged_mr_iid}`)
  }
  const source = await openSpecSource(ctx, actor, run.project_id)
  const mr = await source.gitlab.mergeRequest(source.gitlabProject, iid)
  if (mr.state !== 'merged') throw new AliceError('INVALID_STATE', `Merge request !${iid} is ${mr.state}, not merged`)
  mutate(ctx, actor, (m) => {
    const again = m.db.prepare('SELECT merged_at FROM workflow_runs WHERE id = ?').get(runId) as { merged_at: string | null }
    if (again.merged_at) return
    m.db.prepare('UPDATE workflow_runs SET merged_mr_iid = ?, merge_commit_sha = ?, merged_at = ?, merged_by = ?, updated_at = ? WHERE id = ?').run(iid, mr.mergeCommitSha, m.now, actor.id, m.now, runId)
    m.record({ verb: 'workflow_run.merged', resource: { type: 'workflow_run', id: runId }, data: { mergeRequestIid: iid, mergeCommitSha: mr.mergeCommitSha } })
  })
  return { run: getWorkflowRun(ctx, runId), created: true }
}

/** A person confirms the merged work is live, with a note of where or how. Only once, and only after Merged. */
export function markRunLive(ctx: AppContext, actor: Actor, runId: string, note: string): { run: WorkflowRun; created: boolean } {
  requirePerson(actor)
  const run = findRun(ctx, runId)
  if (run.live_at) return { run: getWorkflowRun(ctx, runId), created: false }
  if (!run.merged_at) throw new AliceError('INVALID_STATE', 'Record the merge first; Live comes after Merged')
  mutate(ctx, actor, (m) => {
    m.db.prepare('UPDATE workflow_runs SET live_at = ?, live_note = ?, live_by = ?, updated_at = ? WHERE id = ? AND live_at IS NULL').run(m.now, note, actor.id, m.now, runId)
    m.record({ verb: 'workflow_run.live', resource: { type: 'workflow_run', id: runId }, data: { note } })
  })
  return { run: getWorkflowRun(ctx, runId), created: true }
}
