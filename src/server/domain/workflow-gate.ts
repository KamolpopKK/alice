import type * as z from 'zod'
import { AliceError } from '../../shared/errors'
import type { TaskStatus } from '../../shared/contracts'
import type { SpecSnapshotFile } from '../../shared/product-spec'
import type { WorkflowGraph, WorkflowNode, WorkflowRun, WorkflowStepDecision, decideWorkflowStepInput } from '../../shared/workflows'
import type { AppContext } from '../context'
import type { DB } from '../db/database'
import { newId } from '../ids'
import { mutate, type Mutation } from './activity'
import type { Actor } from './actors'
import { openSpecSource } from './product-spec'
import { checkSpecSnapshot } from './spec-snapshots'
import { actorCols, actorRefFrom } from './sql'
import { applyTaskPatch, requireTaskRow } from './tasks'
import { getWorkflowRun, mainPathSteps, nextOf, openStep } from './workflow-runs'

/*
 * Spec Gate. Every task status change passes through applyTaskPatch, so the rules here hold for the web
 * app, the Client API, MCP and Task Pads alike:
 * - a review step (one with approvers) finishes only through an approver's decision;
 * - a step after a review step cannot be claimed or finished until that review is approved, and stays
 *   blocked (work kept) when the spec changes after approval;
 * - finishing a step opens the next one exactly once; the run's own task finishes with the run.
 * Approval re-checks the spec revision with GitLab; a changed or unverifiable revision never passes.
 */

// การเปลี่ยนสถานะที่ workflow ทำเอง (ปิดขั้น/ปิดงาน) ไม่ต้องผ่าน guard ของตัวเอง
let internal = 0
function asWorkflow<T>(fn: () => T): T {
  internal++
  try {
    return fn()
  } finally {
    internal--
  }
}

interface RunState {
  id: string
  projectId: string
  status: string
  featureTaskId: string
  featureTitle: string
  versionLabel: string
  graph: WorkflowGraph
  steps: WorkflowNode[]
}

function loadRun(db: DB, runId: string): RunState {
  const r = db
    .prepare(
      `SELECT r.id, r.project_id, r.status, r.task_id, t.title AS feature_title, v.name AS version_name, v.version, v.graph
       FROM workflow_runs r JOIN tasks t ON t.id = r.task_id JOIN workflow_template_versions v ON v.id = r.version_id WHERE r.id = ?`,
    )
    .get(runId) as { id: string; project_id: string; status: string; task_id: string; feature_title: string; version_name: string; version: number; graph: string }
  const graph = JSON.parse(r.graph) as WorkflowGraph
  return {
    id: r.id,
    projectId: r.project_id,
    status: r.status,
    featureTaskId: r.task_id,
    featureTitle: r.feature_title,
    versionLabel: `workflow “${r.version_name}” version ${r.version}`,
    graph,
    steps: mainPathSteps(graph),
  }
}

const isReview = (n: WorkflowNode) => n.approverIds.length > 0

function stepRow(db: DB, runId: string, nodeId: string): { status: string; round: number; task_id: string | null } | undefined {
  return db.prepare('SELECT status, round, task_id FROM workflow_run_steps WHERE run_id = ? AND node_id = ?').get(runId, nodeId) as
    | { status: string; round: number; task_id: string | null }
    | undefined
}

/** The first review step before `nodeId` that is not approved yet, if any. */
export function pendingReviewBefore(db: DB, run: RunState, nodeId: string): WorkflowNode | null {
  for (const n of run.steps) {
    if (n.id === nodeId) return null
    if (isReview(n) && stepRow(db, run.id, n.id)?.status !== 'done') return n
  }
  return null
}

/** Why an open step cannot move on, or null. Used by the run view and by the guard below. */
export function blockedReason(db: DB, runId: string, nodeId: string): string | null {
  const run = loadRun(db, runId)
  if (run.status !== 'active') return null
  const review = pendingReviewBefore(db, run, nodeId)
  return review ? `Waiting for “${review.title}” to approve the spec again before handing on` : null
}

/** Called by applyTaskPatch before a status change is written. Throws when the change would skip the gate. */
export function guardTaskStatus(db: DB, task: { id: string; status: TaskStatus }, next: TaskStatus): void {
  if (internal > 0 || task.status === next) return
  const feature = db.prepare(`SELECT id FROM workflow_runs WHERE task_id = ? AND status = 'active'`).get(task.id) as { id: string } | undefined
  if (feature && (next === 'done' || next === 'canceled')) {
    throw new AliceError('INVALID_STATE', 'This task follows a workflow; it finishes when the workflow’s last step is done')
  }
  const step = db
    .prepare(`SELECT s.run_id, s.node_id, s.status FROM workflow_run_steps s JOIN workflow_runs r ON r.id = s.run_id WHERE s.task_id = ? AND r.status = 'active'`)
    .get(task.id) as { run_id: string; node_id: string; status: string } | undefined
  if (!step) {
    // task ของรอบก่อน (ขั้นที่เปิดใหม่แล้ว) เป็นประวัติ: เปิดกลับไม่ได้
    const old = db.prepare(`SELECT 1 FROM activity_events WHERE resource_type = 'task' AND resource_id = ? AND verb = 'task.created' AND json_extract(data, '$.source') = 'workflow'`).get(task.id)
    if (old && (task.status === 'done' || task.status === 'canceled') && db.prepare(`SELECT 1 FROM workflow_runs r JOIN activity_events e ON json_extract(e.data, '$.runId') = r.id WHERE e.resource_id = ? AND e.verb = 'task.created' AND r.status = 'active'`).get(task.id)) throw new AliceError('INVALID_STATE', 'This step’s earlier round is closed; work on the step’s current task')
    return
  }
  const run = loadRun(db, step.run_id)
  const node = run.steps.find((n) => n.id === step.node_id)!
  if (next === 'canceled') throw new AliceError('INVALID_STATE', 'A workflow step cannot be canceled on its own')
  if (task.status === 'done') throw new AliceError('INVALID_STATE', 'This workflow step is already done')
  if (isReview(node) && next === 'done') {
    throw new AliceError('INVALID_STATE', `“${node.title}” is a review: an approver approves or requests changes on the workflow run instead`)
  }
  if (next === 'in_progress' || next === 'done') {
    const review = pendingReviewBefore(db, run, node.id)
    if (review) throw new AliceError('INVALID_STATE', `The spec needs “${review.title}” to approve it again before this step can go on`, { reviewNodeId: review.id })
  }
}

/** Called by applyTaskPatch after a status change is written: a finished step hands on to the next. */
export function afterTaskStatus(m: Mutation, actor: Actor, taskId: string, next: TaskStatus): void {
  if (internal > 0 || next !== 'done') return
  const step = m.db
    .prepare(`SELECT s.run_id, s.node_id FROM workflow_run_steps s JOIN workflow_runs r ON r.id = s.run_id WHERE s.task_id = ? AND r.status = 'active' AND s.status != 'done'`)
    .get(taskId) as { run_id: string; node_id: string } | undefined
  if (step) finishStep(m, actor, loadRun(m.db, step.run_id), step.node_id)
}

/** Marks a step done and opens the next one (or finishes the run and its task). */
function finishStep(m: Mutation, actor: Actor, run: RunState, nodeId: string): void {
  m.db.prepare(`UPDATE workflow_run_steps SET status = 'done', updated_at = ? WHERE run_id = ? AND node_id = ?`).run(m.now, run.id, nodeId)
  const node = run.steps.find((n) => n.id === nodeId)!
  let next = nextOf(run.graph, nodeId)
  // ขั้นถัดไปที่เปิดไว้แล้ว (เช่นงาน Dev ระหว่างรอรีวิวสเปกใหม่) ทำต่อได้ ไม่เปิดซ้ำ: ข้ามไปหาขั้นแรกที่ยังไม่เสร็จ
  while (next && run.steps.some((s) => s.id === next) && stepRow(m.db, run.id, next)?.status === 'done') next = nextOf(run.graph, next)
  const nextStep = next ? run.steps.find((s) => s.id === next) : undefined
  m.record({ verb: 'workflow_step.done', resource: { type: 'workflow_run', id: run.id }, data: { nodeId, title: node.title, next: nextStep?.title ?? null } })
  if (!nextStep) {
    m.db.prepare(`UPDATE workflow_runs SET status = 'done', current_node_id = NULL, updated_at = ? WHERE id = ?`).run(m.now, run.id)
    const feature = requireTaskRow(m.db, m.workspaceId, run.featureTaskId)
    if (feature.status !== 'done') asWorkflow(() => applyTaskPatch(m, actor, feature, { status: 'done' }, 'task.updated', { source: 'workflow', runId: run.id }))
    m.record({ verb: 'workflow_run.completed', resource: { type: 'workflow_run', id: run.id }, data: { title: run.featureTitle } })
    return
  }
  m.db.prepare('UPDATE workflow_runs SET current_node_id = ?, updated_at = ? WHERE id = ?').run(nextStep.id, m.now, run.id)
  const row = stepRow(m.db, run.id, nextStep.id)
  if (row?.status === 'locked') openStep(m, actor, run, nextStep)
}

/** Locks a step again, so that opening it later creates a fresh task for the next round. */
function relock(m: Mutation, runId: string, nodeId: string): void {
  m.db.prepare(`UPDATE workflow_run_steps SET status = 'locked', task_id = NULL, updated_at = ? WHERE run_id = ? AND node_id = ? AND status != 'locked'`).run(m.now, runId, nodeId)
}

/** Reopens a step for a new round with a new task; the earlier task stays as history. */
function reopen(m: Mutation, actor: Actor, run: RunState, node: WorkflowNode): void {
  const row = stepRow(m.db, run.id, node.id)
  if (row?.task_id) {
    const task = requireTaskRow(m.db, m.workspaceId, row.task_id)
    if (task.status !== 'done' && task.status !== 'canceled') asWorkflow(() => applyTaskPatch(m, actor, task, { status: 'canceled' }, 'task.updated', { source: 'workflow', runId: run.id, superseded: true }))
  }
  relock(m, run.id, node.id)
  openStep(m, actor, run, node)
  m.db.prepare('UPDATE workflow_runs SET current_node_id = ?, updated_at = ? WHERE id = ?').run(node.id, m.now, run.id)
}

const DECISION_SELECT = `SELECT d.*, ${actorCols('a', 'decided_by')} FROM workflow_step_decisions d JOIN actors a ON a.id = d.decided_by`

function toDecision(r: Record<string, unknown>): WorkflowStepDecision {
  return {
    id: r.id as string,
    nodeId: r.node_id as string,
    round: r.round as number,
    decision: r.decision as WorkflowStepDecision['decision'],
    snapshotId: (r.snapshot_id as string | null) ?? null,
    headSha: (r.head_sha as string | null) ?? null,
    note: (r.note as string | null) ?? null,
    evidenceCommitSha: (r.evidence_commit_sha as string | null) ?? null,
    specUnchangedReason: (r.spec_unchanged_reason as string | null) ?? null,
    decidedBy: actorRefFrom(r, 'decided_by')!,
    decidedAt: r.decided_at as string,
  }
}

export function listDecisions(db: DB, runId: string): WorkflowStepDecision[] {
  return (db.prepare(`${DECISION_SELECT} WHERE d.run_id = ? ORDER BY d.decided_at, d.rowid`).all(runId) as Array<Record<string, unknown>>).map(toDecision)
}

function latestSnapshot(db: DB, runId: string): { id: string; files: string } | undefined {
  return db.prepare('SELECT id, files FROM workflow_run_spec_snapshots WHERE run_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(runId) as
    | { id: string; files: string }
    | undefined
}

/**
 * An approver decides a review step. Approving with a connected spec needs the run's latest spec snapshot,
 * re-checked with GitLab now: a newer snapshot answers CONFLICT, a changed or unverifiable revision answers
 * INVALID_STATE. Requesting changes reopens the step the workflow sends work back to. Deciding the same
 * round again returns the recorded decision without opening anything twice.
 */
export async function decideWorkflowStep(
  ctx: AppContext,
  actor: Actor,
  runId: string,
  nodeId: string,
  input: z.infer<typeof decideWorkflowStepInput>,
): Promise<{ run: WorkflowRun; decision: WorkflowStepDecision; created: boolean }> {
  if (actor.kind !== 'human') throw new AliceError('FORBIDDEN', 'Only people approve workflow steps')
  const exists = ctx.db.prepare('SELECT id FROM workflow_runs WHERE id = ? AND workspace_id = ?').get(runId, ctx.workspaceId)
  if (!exists) throw new AliceError('NOT_FOUND', `Workflow run ${runId} not found`)
  const run = loadRun(ctx.db, runId)
  const node = run.steps.find((n) => n.id === nodeId)
  if (!node) throw new AliceError('NOT_FOUND', `Step ${nodeId} not found in this run`)
  if (!isReview(node)) throw new AliceError('INVALID_STATE', `“${node.title}” has no approvers`)
  if (!node.approverIds.includes(actor.id)) throw new AliceError('FORBIDDEN', `Only the approvers of “${node.title}” can decide it`)
  const kind = input.decision === 'approve' ? 'approved' : 'changes_requested'
  const row = stepRow(ctx.db, runId, nodeId)
  const already = row
    ? (ctx.db.prepare(`${DECISION_SELECT} WHERE d.run_id = ? AND d.node_id = ? AND d.round = ?`).get(runId, nodeId, row.round) as Record<string, unknown> | undefined)
    : undefined
  if (already) {
    if (already.decision !== kind) throw new AliceError('INVALID_STATE', `This round of “${node.title}” was already decided`)
    return { run: getWorkflowRun(ctx, runId), decision: toDecision(already), created: false }
  }
  if (run.status !== 'active') throw new AliceError('INVALID_STATE', 'This workflow run is not active')
  if (!row || row.status === 'locked' || row.status === 'done') throw new AliceError('INVALID_STATE', `“${node.title}” is not open for a decision`)

  // ด่านสเปก: อนุมัติได้เฉพาะ revision ล่าสุดที่ GitLab ยืนยันว่ายังตรงกัน
  let snapshotId: string | null = null
  let headSha: string | null = null
  let evidenceCommitSha: string | null = null
  let specUnchangedReason: string | null = null
  const bound = ctx.db.prepare('SELECT 1 FROM project_spec_bindings WHERE project_id = ?').get(run.projectId) !== undefined
  // ด่านปิดไว้ตามเดิม: run ที่เคยอยู่ใต้ด่านสเปก ต้องต่อ Product Spec กลับก่อนจึงอนุมัติได้ ไม่ใช่อนุมัติโดยไม่ตรวจ
  const gated = (ctx.db.prepare('SELECT spec_gated FROM workflow_runs WHERE id = ?').get(runId) as { spec_gated: number }).spec_gated === 1
  if (kind === 'approved' && gated && !bound) {
    throw new AliceError('INVALID_STATE', 'Product Spec is no longer connected to this project. The gate stays closed until the owner connects it again so Alice can check the spec')
  }
  // Verify: ขั้นรีวิวที่มีรีวิวอื่นอยู่ก่อนหน้า ต้องอ้าง code commit ที่ GitLab รู้จักจริง
  const isVerify = run.steps.slice(0, run.steps.findIndex((n) => n.id === nodeId)).some(isReview)
  if (kind === 'approved' && isVerify) {
    if (!input.commitSha) throw new AliceError('VALIDATION_ERROR', `Approving “${node.title}” needs the code commit it verifies (commitSha)`)
    if (!bound) throw new AliceError('INVALID_STATE', 'Connect the project’s GitLab repository (Product Spec) so Alice can confirm the commit')
    const source = await openSpecSource(ctx, actor, run.projectId)
    evidenceCommitSha = await source.gitlab.commitSha(source.gitlabProject, input.commitSha)
  }
  const latest = latestSnapshot(ctx.db, runId)
  const unchangedBefore = ctx.db.prepare(`SELECT 1 FROM workflow_step_decisions WHERE run_id = ? AND decision = 'approved' AND spec_unchanged_reason IS NOT NULL`).get(runId) !== undefined
  if (bound && kind === 'approved' && input.specUnchanged) {
    // bugfix/refactor: อ้างสเปกบน branch หลักตามที่เป็นอยู่ พร้อมเหตุผล ไม่ต้องมี MR หรือ diff
    if (latest) throw new AliceError('INVALID_STATE', 'A merge request is linked to this run; approve its spec revision instead')
    const source = await openSpecSource(ctx, actor, run.projectId)
    headSha = await source.gitlab.commitSha(source.gitlabProject, source.defaultBranch)
    specUnchangedReason = input.specUnchanged.reason
  } else if (bound && kind === 'approved' && !latest && unchangedBefore) {
    // สเปกเดิมได้รับการยืนยันแล้วในรอบก่อน: ขั้น Verify ไม่ต้องมี snapshot
  } else if (bound && kind === 'approved') {
    if (!latest) throw new AliceError('INVALID_STATE', 'Link the merge request that changes the spec, or approve the spec as it is with a reason, before approving')
    if (input.snapshotId !== latest.id) {
      throw new AliceError('CONFLICT', 'A newer spec revision was linked; reload and review it before approving', { latestSnapshotId: latest.id })
    }
    const check = await checkSpecSnapshot(ctx, actor, runId, latest.id)
    if (check.status === 'unverifiable') throw new AliceError('INVALID_STATE', `${check.message}. The gate stays closed until GitLab confirms the revision`, { check })
    if (check.status === 'changed') throw new AliceError('INVALID_STATE', 'The spec changed since this revision; link the new head and review it', { check })
    snapshotId = latest.id
    headSha = check.headSha
  } else if (input.snapshotId) {
    snapshotId = input.snapshotId
  }

  const result = mutate(ctx, actor, (m) => {
    const fresh = loadRun(m.db, runId)
    const current = stepRow(m.db, runId, nodeId)!
    if (fresh.status !== 'active' || current.round !== row.round || current.status === 'done' || current.status === 'locked') {
      throw new AliceError('CONFLICT', 'The run moved on while you were deciding; reload it')
    }
    if (snapshotId && latestSnapshot(m.db, runId)?.id !== snapshotId && kind === 'approved') {
      throw new AliceError('CONFLICT', 'A newer spec revision was linked; reload and review it before approving')
    }
    const id = newId('wfd')
    m.db
      .prepare(
        `INSERT INTO workflow_step_decisions (id, workspace_id, run_id, node_id, round, decision, snapshot_id, head_sha, note, evidence_commit_sha, spec_unchanged_reason, decided_by, decided_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, m.workspaceId, runId, nodeId, current.round, kind, snapshotId, headSha, input.note ?? null, evidenceCommitSha, specUnchangedReason, actor.id, m.now)
    m.record({
      verb: kind === 'approved' ? 'workflow_step.approved' : 'workflow_step.changes_requested',
      resource: { type: 'workflow_run', id: runId },
      data: { nodeId, title: node.title, round: current.round, snapshotId, headSha, note: input.note ?? null, commitSha: evidenceCommitSha, specUnchanged: specUnchangedReason !== null },
    })
    const task = current.task_id ? requireTaskRow(m.db, m.workspaceId, current.task_id) : null
    if (task && task.status !== 'done') asWorkflow(() => applyTaskPatch(m, actor, task, { status: 'done' }, 'task.updated', { source: 'workflow', runId, decision: kind }))
    if (kind === 'approved') {
      finishStep(m, actor, fresh, nodeId)
    } else {
      // ส่งกลับไปขั้นที่ workflow กำหนด: ขั้นระหว่างทางกลับเป็น locked และเปิดขั้นปลายทางรอบใหม่
      const targetId = fresh.graph.edges.find((e) => e.kind === 'request_changes' && e.from === nodeId)?.to
      const target = targetId ? fresh.steps.find((s) => s.id === targetId) : undefined
      if (!target) throw new AliceError('INVALID_STATE', `“${node.title}” has no step to send changes back to`)
      const from = fresh.steps.findIndex((s) => s.id === target.id)
      const to = fresh.steps.findIndex((s) => s.id === nodeId)
      m.db.prepare(`UPDATE workflow_run_steps SET status = 'done', updated_at = ? WHERE run_id = ? AND node_id = ?`).run(m.now, runId, nodeId)
      for (const s of fresh.steps.slice(from + 1, to + 1)) relock(m, runId, s.id)
      reopen(m, actor, fresh, target)
    }
    return id
  })
  const decision = toDecision(ctx.db.prepare(`${DECISION_SELECT} WHERE d.id = ?`).get(result.value) as Record<string, unknown>)
  return { run: getWorkflowRun(ctx, runId), decision, created: true }
}

const fileKey = (f: SpecSnapshotFile) => `${f.change}|${f.previousPath ?? ''}|${f.before ?? ''}|${f.after ?? ''}`

/**
 * After a new spec snapshot is linked: if a review already approved a different spec revision, that review
 * opens again (the approval stays in history) and later steps stay blocked until it is approved again.
 */
export function requireReReviewIfSpecChanged(m: Mutation, actor: Actor, runId: string, snapshotFiles: SpecSnapshotFile[]): boolean {
  const approved = m.db
    .prepare(
      `SELECT d.node_id, s.files FROM workflow_step_decisions d JOIN workflow_run_spec_snapshots s ON s.id = d.snapshot_id
       WHERE d.run_id = ? AND d.decision = 'approved' ORDER BY d.decided_at DESC, d.rowid DESC LIMIT 1`,
    )
    .get(runId) as { node_id: string; files: string } | undefined
  if (!approved) return false
  const run = loadRun(m.db, runId)
  if (run.status !== 'active') return false
  const before = new Map((JSON.parse(approved.files) as SpecSnapshotFile[]).map((f) => [f.path, fileKey(f)]))
  const after = new Map(snapshotFiles.map((f) => [f.path, fileKey(f)]))
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter((p) => before.get(p) !== after.get(p))
  if (changed.length === 0) return false
  const review = run.steps.find((n) => n.id === approved.node_id)
  if (!review || stepRow(m.db, runId, review.id)?.status !== 'done') return false
  reopen(m, actor, run, review)
  m.record({ verb: 'workflow_run.spec_review_required', resource: { type: 'workflow_run', id: runId }, data: { nodeId: review.id, title: review.title, specFiles: changed.length } })
  return true
}
