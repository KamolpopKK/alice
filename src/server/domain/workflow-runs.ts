import type * as z from 'zod'
import type { ActorRef } from '../../shared/contracts'
import { AliceError } from '../../shared/errors'
import type {
  TaskWorkflow,
  WorkflowGraph,
  WorkflowNode,
  WorkflowRun,
  WorkflowRunStatus,
  WorkflowRunStep,
  WorkflowRunTaskRef,
  WorkflowStepStatus,
  startWorkflowRunInput,
} from '../../shared/workflows'
import type { AppContext } from '../context'
import type { DB } from '../db/database'
import { newId } from '../ids'
import { mutate, type Mutation } from './activity'
import { findActorRow, type Actor } from './actors'
import { actorCols, actorRefFrom } from './sql'
import { insertTask, requireTaskRow } from './tasks'
import { blockedReason, listDecisions } from './workflow-gate'

/*
 * Workflow runs (capability `workflow-runs`). Starting a run pins one published version and opens the
 * first step: its task is created as a subtask of the feature task. Later steps stay locked until the
 * step before them finishes. Tasks outside a run are not affected in any way.
 */

interface RunRow {
  id: string
  project_id: string
  template_id: string
  version_id: string
  task_id: string
  status: WorkflowRunStatus
  current_node_id: string | null
  created_at: string
  updated_at: string
  template_name: string
  version_number: number
  version_name: string
  graph: string
  [key: string]: unknown
}

interface StepRow {
  node_id: string
  status: WorkflowStepStatus
  round: number
  task_id: string | null
}

const RUN_SELECT = `SELECT r.*, t.name AS template_name, v.version AS version_number, v.name AS version_name, v.graph, ${actorCols('cb', 'created_by')}
  FROM workflow_runs r JOIN workflow_templates t ON t.id = r.template_id JOIN workflow_template_versions v ON v.id = r.version_id
  LEFT JOIN actors cb ON cb.id = r.created_by`

export const nextOf = (g: WorkflowGraph, id: string) => g.edges.find((e) => e.kind === 'next' && e.from === id)?.to ?? null

/** Step nodes in main-path order (a published graph always has exactly one path). */
export function mainPathSteps(g: WorkflowGraph): WorkflowNode[] {
  const byId = new Map(g.nodes.map((n) => [n.id, n]))
  const out: WorkflowNode[] = []
  const seen = new Set<string>()
  let current = nextOf(g, g.nodes.find((n) => n.kind === 'start')!.id)
  while (current && !seen.has(current)) {
    seen.add(current)
    const node = byId.get(current)!
    if (node.kind === 'step') out.push(node)
    current = nextOf(g, current)
  }
  return out
}

function taskRef(db: DB, id: string): WorkflowRunTaskRef | null {
  const row = db.prepare(`SELECT t.id, t.title, t.status, ${actorCols('a', 'assignee')} FROM tasks t LEFT JOIN actors a ON a.id = t.assignee_id WHERE t.id = ?`).get(id) as
    | (Record<string, unknown> & { id: string; title: string; status: string })
    | undefined
  return row ? { id: row.id, title: row.title, status: row.status, assignee: actorRefFrom(row, 'assignee') } : null
}

function actorRef(db: DB, id: string | null): ActorRef | null {
  if (!id) return null
  const row = findActorRow(db, id)
  return row ? { id: row.id, kind: row.kind, displayName: row.display_name } : null
}

function toRun(db: DB, r: RunRow): WorkflowRun {
  const graph = JSON.parse(r.graph) as WorkflowGraph
  const rows = new Map((db.prepare('SELECT node_id, status, round, task_id FROM workflow_run_steps WHERE run_id = ?').all(r.id) as StepRow[]).map((s) => [s.node_id, s]))
  const path = mainPathSteps(graph)
  const steps = path.map((node, i): WorkflowRunStep => {
    const row = rows.get(node.id)
    const status = row?.status ?? 'locked'
    const previous = path[i - 1]
    return {
      nodeId: node.id,
      title: node.title,
      status,
      round: row?.round ?? 0,
      task: row?.task_id ? taskRef(db, row.task_id) : null,
      assignee: actorRef(db, node.assigneeId),
      approvers: node.approverIds.map((id) => actorRef(db, id)).filter((a): a is ActorRef => a !== null),
      skill: node.skill,
      evidence: node.evidence,
      nextNodeId: nextOf(graph, node.id),
      requestChangesTo: graph.edges.find((e) => e.kind === 'request_changes' && e.from === node.id)?.to ?? null,
      lockedReason: status === 'locked' ? (previous ? `Waiting for “${previous.title}” to finish` : 'Waiting for the run to start') : null,
      blockedReason: status === 'ready' || status === 'in_progress' ? blockedReason(db, r.id, node.id) : null,
    }
  })
  return {
    id: r.id,
    projectId: r.project_id,
    status: r.status,
    template: { id: r.template_id, name: r.template_name },
    version: { id: r.version_id, version: r.version_number, name: r.version_name },
    task: taskRef(db, r.task_id)!,
    currentNodeId: r.current_node_id,
    graph,
    steps,
    decisions: listDecisions(db, r.id),
    delivery: {
      merged: r.merged_at
        ? { mergeRequestIid: r.merged_mr_iid as number, mergeCommitSha: (r.merge_commit_sha as string | null) ?? null, at: r.merged_at as string, by: actorRef(db, (r.merged_by as string | null) ?? null) }
        : null,
      live: r.live_at ? { note: r.live_note as string, at: r.live_at as string, by: actorRef(db, (r.live_by as string | null) ?? null) } : null,
    },
    startedAt: r.created_at,
    startedBy: actorRefFrom(r, 'created_by'),
    updatedAt: r.updated_at,
  }
}

function findRun(db: DB, workspaceId: string, id: string): RunRow {
  const row = db.prepare(`${RUN_SELECT} WHERE r.id = ? AND r.workspace_id = ?`).get(id, workspaceId) as RunRow | undefined
  if (!row) throw new AliceError('NOT_FOUND', `Workflow run ${id} not found`)
  return row
}

export function getWorkflowRun(ctx: AppContext, id: string): WorkflowRun {
  return toRun(ctx.db, findRun(ctx.db, ctx.workspaceId, id))
}

/** The run a task belongs to, as its feature task or as one step's task; null when it has none. */
export function getTaskWorkflow(ctx: AppContext, taskId: string): { workflow: TaskWorkflow | null } {
  requireTaskRow(ctx.db, ctx.workspaceId, taskId)
  const feature = ctx.db.prepare(`${RUN_SELECT} WHERE r.task_id = ? AND r.workspace_id = ?`).get(taskId, ctx.workspaceId) as RunRow | undefined
  if (feature) return { workflow: { run: toRun(ctx.db, feature), role: 'feature', nodeId: null } }
  const step = ctx.db.prepare('SELECT run_id, node_id FROM workflow_run_steps WHERE task_id = ?').get(taskId) as { run_id: string; node_id: string } | undefined
  if (!step) return { workflow: null }
  return { workflow: { run: toRun(ctx.db, findRun(ctx.db, ctx.workspaceId, step.run_id)), role: 'step', nodeId: step.node_id } }
}

export function listWorkflowRuns(ctx: AppContext, templateId: string): WorkflowRun[] {
  const rows = ctx.db.prepare(`${RUN_SELECT} WHERE r.template_id = ? AND r.workspace_id = ? ORDER BY r.created_at DESC, r.id`).all(templateId, ctx.workspaceId) as RunRow[]
  return rows.map((r) => toRun(ctx.db, r))
}

/**
 * Opens a step: creates its task once (a retry finds the existing task) and marks the step ready.
 * The task is a subtask of the feature task and is assigned as the pinned version says, when that
 * person or agent is still active.
 */
export function openStep(m: Mutation, actor: Actor, run: { id: string; projectId: string; featureTaskId: string; featureTitle: string; versionLabel: string }, node: WorkflowNode): string {
  const existing = m.db.prepare('SELECT task_id FROM workflow_run_steps WHERE run_id = ? AND node_id = ?').get(run.id, node.id) as { task_id: string | null } | undefined
  if (existing?.task_id) return existing.task_id
  const assignee = node.assigneeId ? findActorRow(m.db, node.assigneeId) : undefined
  const assigneeId = assignee && assignee.workspace_id === m.workspaceId && !assignee.deactivated_at ? assignee.id : null
  const evidence = node.evidence.length ? `\n\nEvidence to attach before finishing:\n${node.evidence.map((e) => `- ${e}`).join('\n')}` : ''
  const taskId = insertTask(
    m,
    actor,
    {
      title: node.title,
      description: `Step “${node.title}” of ${run.versionLabel} for “${run.featureTitle}”.${node.skill ? `\n\nSkill: \`${node.skill}\`` : ''}${evidence}`,
      projectId: run.projectId,
      status: 'ready',
      priority: 'none',
      labels: [],
      assigneeId,
      parentId: run.featureTaskId,
    },
    { source: 'workflow', runId: run.id, nodeId: node.id },
  )
  m.db
    .prepare(
      `INSERT INTO workflow_run_steps (run_id, node_id, status, round, task_id, updated_at) VALUES (?, ?, 'ready', 1, ?, ?)
       ON CONFLICT (run_id, node_id) DO UPDATE SET status = 'ready', round = round + 1, task_id = excluded.task_id, updated_at = excluded.updated_at`,
    )
    .run(run.id, node.id, taskId, m.now)
  return taskId
}

/**
 * Starts a run for a task on a published version (the latest unless `version` is given). Starting the
 * same task on the same version again returns the run it already has (`created: false`).
 */
export function startWorkflowRun(ctx: AppContext, actor: Actor, templateId: string, input: z.infer<typeof startWorkflowRunInput>): { run: WorkflowRun; created: boolean } {
  if (actor.kind !== 'human') throw new AliceError('FORBIDDEN', 'Only people start workflow runs')
  const { value } = mutate(ctx, actor, (m) => {
    const template = m.db.prepare('SELECT id, project_id, name FROM workflow_templates WHERE id = ? AND workspace_id = ?').get(templateId, m.workspaceId) as
      | { id: string; project_id: string; name: string }
      | undefined
    if (!template) throw new AliceError('NOT_FOUND', `Workflow template ${templateId} not found`)
    const version = (
      input.version === undefined
        ? m.db.prepare('SELECT id, version, name, graph FROM workflow_template_versions WHERE template_id = ? ORDER BY version DESC LIMIT 1').get(templateId)
        : m.db.prepare('SELECT id, version, name, graph FROM workflow_template_versions WHERE template_id = ? AND version = ?').get(templateId, input.version)
    ) as { id: string; version: number; name: string; graph: string } | undefined
    if (!version) throw new AliceError(input.version === undefined ? 'INVALID_STATE' : 'NOT_FOUND', input.version === undefined ? 'Publish the template before starting work on it' : `Version ${input.version} not found`)

    const task = requireTaskRow(m.db, m.workspaceId, input.taskId)
    const existing = m.db.prepare('SELECT id, version_id FROM workflow_runs WHERE task_id = ?').get(task.id) as { id: string; version_id: string } | undefined
    if (existing) {
      if (existing.version_id === version.id) return { runId: existing.id, created: false }
      throw new AliceError('INVALID_STATE', 'This task already follows a workflow')
    }
    if (m.db.prepare('SELECT 1 FROM workflow_run_steps WHERE task_id = ?').get(task.id)) throw new AliceError('INVALID_STATE', 'This task is a step of another workflow run')
    if (task.archived_at) throw new AliceError('INVALID_STATE', 'Restore the task before starting a workflow')
    if (task.status === 'done' || task.status === 'canceled') throw new AliceError('INVALID_STATE', 'Reopen the task before starting a workflow')
    if (task.project_id !== template.project_id) throw new AliceError('VALIDATION_ERROR', 'The task must be in the same project as the workflow template')

    const graph = JSON.parse(version.graph) as WorkflowGraph
    const steps = mainPathSteps(graph)
    const runId = newId('wfr')
    m.db
      .prepare(
        `INSERT INTO workflow_runs (id, workspace_id, project_id, template_id, version_id, task_id, status, current_node_id, spec_gated, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'active', ?, EXISTS (SELECT 1 FROM project_spec_bindings WHERE project_id = ?), ?, ?, ?)`,
      )
      .run(runId, m.workspaceId, template.project_id, templateId, version.id, task.id, steps[0]?.id ?? null, template.project_id, actor.id, m.now, m.now)
    const insertLocked = m.db.prepare(`INSERT INTO workflow_run_steps (run_id, node_id, status, round, task_id, updated_at) VALUES (?, ?, 'locked', 0, NULL, ?)`)
    for (const step of steps.slice(1)) insertLocked.run(runId, step.id, m.now)
    m.record({
      verb: 'workflow.started',
      resource: { type: 'task', id: task.id },
      data: { runId, templateId, templateName: template.name, version: version.version, title: task.title },
      alsoInvalidate: [{ type: 'workflow_run', id: runId }],
    })
    if (steps[0])
      openStep(m, actor, { id: runId, projectId: template.project_id, featureTaskId: task.id, featureTitle: task.title, versionLabel: `workflow “${version.name}” version ${version.version}` }, steps[0])
    return { runId, created: true }
  })
  return { run: getWorkflowRun(ctx, value.runId), created: value.created }
}
