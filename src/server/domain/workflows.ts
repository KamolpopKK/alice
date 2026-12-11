import type * as z from 'zod'
import type { ActorRef } from '../../shared/contracts'
import { AliceError } from '../../shared/errors'
import {
  starterWorkflowGraph,
  workflowGraphIssues,
  type WorkflowChoice,
  type WorkflowGraph,
  type WorkflowGraphIssue,
  type WorkflowTemplate,
  type WorkflowTemplateSummary,
  type WorkflowVersion,
  type WorkflowVersionSummary,
  type createWorkflowTemplateInput,
  type saveWorkflowDraftInput,
  type setWorkflowPublishersInput,
  type setDefaultWorkflowInput,
} from '../../shared/workflows'
import type { AppContext } from '../context'
import type { DB } from '../db/database'
import { mainPathSteps } from './workflow-runs'
import { newId } from '../ids'
import { mutate } from './activity'
import { findActorRow, requireOwner, type Actor } from './actors'
import { findProjectRow, getProject } from './projects'
import type { Project } from '../../shared/contracts'
import { actorCols, actorRefFrom } from './sql'

/*
 * Workflow templates (capability `workflow-templates`). The draft is edited in place and guarded by
 * `draft_revision`; publishing copies it into an immutable version (a trigger refuses updates). Only
 * people edit or publish: the Client API does not accept agent credentials, and the domain checks again.
 */

interface TemplateRow {
  id: string
  project_id: string
  name: string
  description: string
  draft_graph: string
  draft_revision: number
  created_at: string
  updated_at: string
  [key: string]: unknown
}

interface VersionRow {
  id: string
  template_id: string
  version: number
  name: string
  graph: string
  draft_revision: number
  published_at: string
  [key: string]: unknown
}

const TEMPLATE_SELECT = `SELECT t.*, ${actorCols('ub', 'updated_by')} FROM workflow_templates t LEFT JOIN actors ub ON ub.id = t.updated_by`
const VERSION_SELECT = `SELECT v.*, ${actorCols('pb', 'published_by')} FROM workflow_template_versions v LEFT JOIN actors pb ON pb.id = v.published_by`

function requirePerson(actor: Actor): void {
  if (actor.kind !== 'human') throw new AliceError('FORBIDDEN', 'Only people can edit or publish workflow templates')
}

function requireProject(db: DB, workspaceId: string, projectId: string, forWrite: boolean): void {
  const row = findProjectRow(db, workspaceId, projectId)
  if (!row) throw new AliceError('NOT_FOUND', `Project ${projectId} not found`)
  if (forWrite && row.archived_at) throw new AliceError('INVALID_STATE', 'Restore the project before changing its workflow templates')
}

function findTemplate(db: DB, workspaceId: string, id: string): TemplateRow {
  const row = db.prepare(`${TEMPLATE_SELECT} WHERE t.id = ? AND t.workspace_id = ?`).get(id, workspaceId) as TemplateRow | undefined
  if (!row) throw new AliceError('NOT_FOUND', `Workflow template ${id} not found`)
  return row
}

const toVersionSummary = (r: VersionRow): WorkflowVersionSummary => ({
  id: r.id,
  version: r.version,
  draftRevision: r.draft_revision,
  publishedAt: r.published_at,
  publishedBy: actorRefFrom(r, 'published_by'),
})

function latestVersion(db: DB, templateId: string): VersionRow | undefined {
  return db.prepare(`${VERSION_SELECT} WHERE v.template_id = ? ORDER BY v.version DESC LIMIT 1`).get(templateId) as VersionRow | undefined
}

function toSummary(db: DB, actor: Actor, r: TemplateRow): WorkflowTemplateSummary {
  const latest = latestVersion(db, r.id)
  const project = db.prepare('SELECT default_workflow_template_id FROM projects WHERE id = ?').get(r.project_id) as { default_workflow_template_id: string | null } | undefined
  const hasSteps = latest ? (JSON.parse(latest.graph) as WorkflowGraph).nodes.some((n) => n.kind === 'step') : false
  return {
    id: r.id,
    projectId: r.project_id,
    name: r.name,
    description: r.description,
    draftRevision: r.draft_revision,
    latestVersion: latest ? toVersionSummary(latest) : null,
    hasUnpublishedChanges: !latest || latest.draft_revision !== r.draft_revision,
    isDefault: project?.default_workflow_template_id === r.id,
    hasSteps,
    canPublish: mayPublish(db, actor, r.id),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    updatedBy: actorRefFrom(r, 'updated_by'),
  }
}

function publisherRefs(db: DB, templateId: string): ActorRef[] {
  const rows = db
    .prepare(`SELECT ${actorCols('a', 'actor')} FROM workflow_template_publishers p JOIN actors a ON a.id = p.actor_id WHERE p.template_id = ? ORDER BY a.display_name COLLATE NOCASE, a.id`)
    .all(templateId) as Array<Record<string, unknown>>
  return rows.map((r) => actorRefFrom(r, 'actor')!)
}

function mayPublish(db: DB, actor: Actor, templateId: string): boolean {
  if (actor.kind !== 'human') return false
  if (actor.isOwner) return true
  return db.prepare('SELECT 1 FROM workflow_template_publishers WHERE template_id = ? AND actor_id = ?').get(templateId, actor.id) !== undefined
}

/** Graph issues plus the checks only the server can make: named people and agents must exist and be active. */
function graphIssues(db: DB, workspaceId: string, graph: WorkflowGraph): WorkflowGraphIssue[] {
  const issues = workflowGraphIssues(graph)
  for (const node of graph.nodes) {
    const check = (id: string, role: 'assignee' | 'approver') => {
      const row = findActorRow(db, id)
      if (!row || row.workspace_id !== workspaceId || row.deactivated_at) {
        issues.push({ code: 'unknown_actor', message: `The ${role} of "${node.title}" is not an active member of this workspace`, nodeId: node.id })
      } else if (role === 'approver' && row.kind !== 'human') {
        issues.push({ code: 'approver_not_person', message: `Only people approve: "${row.display_name}" cannot approve "${node.title}"`, nodeId: node.id })
      }
    }
    if (node.assigneeId) check(node.assigneeId, 'assignee')
    for (const id of node.approverIds) check(id, 'approver')
  }
  return issues
}

function toTemplate(db: DB, workspaceId: string, actor: Actor, r: TemplateRow): WorkflowTemplate {
  const graph = JSON.parse(r.draft_graph) as WorkflowGraph
  const versions = (db.prepare(`${VERSION_SELECT} WHERE v.template_id = ? ORDER BY v.version DESC`).all(r.id) as VersionRow[]).map(toVersionSummary)
  return {
    ...toSummary(db, actor, r),
    graph,
    issues: graphIssues(db, workspaceId, graph),
    publishers: publisherRefs(db, r.id),
    versions,
  }
}

export function listWorkflowTemplates(ctx: AppContext, actor: Actor, projectId: string): WorkflowTemplateSummary[] {
  requireProject(ctx.db, ctx.workspaceId, projectId, false)
  const rows = ctx.db.prepare(`${TEMPLATE_SELECT} WHERE t.workspace_id = ? AND t.project_id = ? ORDER BY t.name COLLATE NOCASE, t.id`).all(ctx.workspaceId, projectId) as TemplateRow[]
  return rows.map((r) => toSummary(ctx.db, actor, r))
}

/** Published workflows a new task in this project can follow, with the Default first and each one's steps in order. */
export function listWorkflowChoices(ctx: AppContext, actor: Actor, projectId: string): { items: WorkflowChoice[] } {
  const items = listWorkflowTemplates(ctx, actor, projectId)
    .filter((t) => t.latestVersion)
    .map((t) => {
      const graph = JSON.parse(latestVersion(ctx.db, t.id)!.graph) as WorkflowGraph
      return {
        id: t.id,
        name: t.name,
        description: t.description,
        isDefault: t.isDefault,
        version: t.latestVersion!.version,
        steps: mainPathSteps(graph).map((n) => ({ nodeId: n.id, title: n.title, kind: n.approverIds.length > 0 ? ('review' as const) : ('work' as const), skill: n.skill })),
      }
    })
  items.sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
  return { items }
}

export function getWorkflowTemplate(ctx: AppContext, actor: Actor, id: string): WorkflowTemplate {
  return toTemplate(ctx.db, ctx.workspaceId, actor, findTemplate(ctx.db, ctx.workspaceId, id))
}

export function createWorkflowTemplate(ctx: AppContext, actor: Actor, projectId: string, input: z.infer<typeof createWorkflowTemplateInput>): { template: WorkflowTemplate } {
  requirePerson(actor)
  const { value: id } = mutate(ctx, actor, (m) => {
    requireProject(m.db, m.workspaceId, projectId, true)
    const id = newId('wft')
    m.db
      .prepare(
        `INSERT INTO workflow_templates (id, workspace_id, project_id, name, description, draft_graph, draft_revision, created_by, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      )
      .run(id, m.workspaceId, projectId, input.name, input.description, JSON.stringify(starterWorkflowGraph()), actor.id, actor.id, m.now, m.now)
    m.record({ verb: 'workflow_template.created', resource: { type: 'workflow_template', id }, data: { name: input.name, projectId }, alsoInvalidate: [{ type: 'project', id: projectId }] })
    return id
  })
  return { template: getWorkflowTemplate(ctx, actor, id) }
}

/** Saves the draft. `baseRevision` must be the current draft revision, otherwise CONFLICT (reload first). */
export function saveWorkflowDraft(ctx: AppContext, actor: Actor, id: string, input: z.infer<typeof saveWorkflowDraftInput>): { template: WorkflowTemplate } {
  requirePerson(actor)
  mutate(ctx, actor, (m) => {
    const row = findTemplate(m.db, m.workspaceId, id)
    requireProject(m.db, m.workspaceId, row.project_id, true)
    if (input.baseRevision !== row.draft_revision)
      throw new AliceError('CONFLICT', 'This draft changed since you opened it; reload it before saving', { draftRevision: row.draft_revision })
    const name = input.name ?? row.name
    const description = input.description ?? row.description
    const graph = input.graph ? JSON.stringify(input.graph) : row.draft_graph
    const changed = [name !== row.name && 'name', description !== row.description && 'description', graph !== row.draft_graph && 'graph'].filter(Boolean) as string[]
    if (changed.length === 0) return
    m.db
      .prepare('UPDATE workflow_templates SET name = ?, description = ?, draft_graph = ?, draft_revision = draft_revision + 1, updated_by = ?, updated_at = ? WHERE id = ?')
      .run(name, description, graph, actor.id, m.now, id)
    m.record({ verb: 'workflow_template.draft_saved', resource: { type: 'workflow_template', id }, data: { name, changed, draftRevision: row.draft_revision + 1 } })
  })
  return { template: getWorkflowTemplate(ctx, actor, id) }
}

/**
 * Publishes the draft revision the person reviewed as a new immutable version. Retrying the same revision
 * returns the version it already produced (`created: false`) instead of publishing twice.
 */
export function publishWorkflowTemplate(ctx: AppContext, actor: Actor, id: string, draftRevision: number): { version: WorkflowVersion; created: boolean } {
  requirePerson(actor)
  const { value } = mutate(ctx, actor, (m) => {
    const row = findTemplate(m.db, m.workspaceId, id)
    if (!mayPublish(m.db, actor, id)) throw new AliceError('FORBIDDEN', 'Only the workspace owner or a named publisher can publish this template')
    const latest = latestVersion(m.db, id)
    if (latest && latest.draft_revision === draftRevision) return { versionId: latest.id, created: false }
    requireProject(m.db, m.workspaceId, row.project_id, true)
    if (draftRevision !== row.draft_revision)
      throw new AliceError('CONFLICT', 'The draft changed after you reviewed it; review the latest draft before publishing', { draftRevision: row.draft_revision })
    const graph = JSON.parse(row.draft_graph) as WorkflowGraph
    const issues = graphIssues(m.db, m.workspaceId, graph)
    if (issues.length > 0) throw new AliceError('VALIDATION_ERROR', 'Fix the workflow before publishing', { issues })
    const versionId = newId('wfv')
    const version = (latest?.version ?? 0) + 1
    m.db
      .prepare('INSERT INTO workflow_template_versions (id, template_id, version, name, graph, draft_revision, published_by, published_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(versionId, id, version, row.name, row.draft_graph, row.draft_revision, actor.id, m.now)
    m.record({ verb: 'workflow_template.published', resource: { type: 'workflow_template', id }, data: { name: row.name, version, versionId, draftRevision } })
    return { versionId, created: true }
  })
  return { version: getWorkflowVersionById(ctx, value.versionId), created: value.created }
}

function getWorkflowVersionById(ctx: AppContext, versionId: string): WorkflowVersion {
  const row = ctx.db.prepare(`${VERSION_SELECT} WHERE v.id = ?`).get(versionId) as VersionRow
  return { ...toVersionSummary(row), templateId: row.template_id, name: row.name, graph: JSON.parse(row.graph) as WorkflowGraph }
}

export function getWorkflowVersion(ctx: AppContext, templateId: string, version: number): WorkflowVersion {
  findTemplate(ctx.db, ctx.workspaceId, templateId)
  const row = ctx.db.prepare('SELECT id FROM workflow_template_versions WHERE template_id = ? AND version = ?').get(templateId, version) as { id: string } | undefined
  if (!row) throw new AliceError('NOT_FOUND', `Version ${version} of workflow template ${templateId} not found`)
  return getWorkflowVersionById(ctx, row.id)
}

/** Owner only: replaces the people (besides the owner) who may publish the template. */
export function setWorkflowPublishers(ctx: AppContext, actor: Actor, id: string, input: z.infer<typeof setWorkflowPublishersInput>): { template: WorkflowTemplate } {
  requireOwner(actor)
  mutate(ctx, actor, (m) => {
    findTemplate(m.db, m.workspaceId, id)
    const wanted = [...new Set(input.actorIds)]
    for (const actorId of wanted) {
      const row = findActorRow(m.db, actorId)
      if (!row || row.workspace_id !== m.workspaceId) throw new AliceError('NOT_FOUND', `Actor ${actorId} not found`)
      if (row.deactivated_at) throw new AliceError('INVALID_STATE', `${row.display_name} is deactivated`)
      if (row.kind !== 'human') throw new AliceError('VALIDATION_ERROR', `Only people can publish: ${row.display_name} is an agent`)
    }
    const current = (m.db.prepare('SELECT actor_id FROM workflow_template_publishers WHERE template_id = ?').all(id) as Array<{ actor_id: string }>).map((r) => r.actor_id)
    const added = wanted.filter((a) => !current.includes(a))
    const removed = current.filter((a) => !wanted.includes(a))
    if (added.length === 0 && removed.length === 0) return
    for (const a of removed) m.db.prepare('DELETE FROM workflow_template_publishers WHERE template_id = ? AND actor_id = ?').run(id, a)
    for (const a of added) m.db.prepare('INSERT INTO workflow_template_publishers (template_id, actor_id, added_by, added_at) VALUES (?, ?, ?, ?)').run(id, a, actor.id, m.now)
    m.record({ verb: 'workflow_template.publishers_changed', resource: { type: 'workflow_template', id }, data: { added, removed } })
  })
  return { template: getWorkflowTemplate(ctx, actor, id) }
}

/**
 * Makes a published template the project's Default. Tasks created afterwards follow it unless they choose
 * another; tasks that exist keep the version they were created with.
 */
export function setDefaultWorkflow(ctx: AppContext, actor: Actor, projectId: string, input: z.infer<typeof setDefaultWorkflowInput>): { project: Project } {
  requirePerson(actor)
  mutate(ctx, actor, (m) => {
    requireProject(m.db, m.workspaceId, projectId, true)
    const row = m.db.prepare('SELECT id, project_id, name FROM workflow_templates WHERE id = ? AND workspace_id = ?').get(input.templateId, m.workspaceId) as
      | { id: string; project_id: string; name: string }
      | undefined
    if (!row || row.project_id !== projectId) throw new AliceError('VALIDATION_ERROR', 'Choose a workflow template of this project', { field: 'templateId' })
    if (!latestVersion(m.db, row.id)) throw new AliceError('VALIDATION_ERROR', `Publish “${row.name}” before making it the Default`, { field: 'templateId' })
    if (!mayPublish(m.db, actor, row.id)) throw new AliceError('FORBIDDEN', 'Only the workspace owner or a named publisher of this template can make it the Default')
    const current = (m.db.prepare('SELECT default_workflow_template_id AS id FROM projects WHERE id = ?').get(projectId) as { id: string | null }).id
    if (current === row.id) return
    m.db.prepare('UPDATE projects SET default_workflow_template_id = ?, updated_by = ?, updated_at = ? WHERE id = ?').run(row.id, actor.id, m.now, projectId)
    m.record({
      verb: 'project.updated',
      resource: { type: 'project', id: projectId },
      data: { changes: { defaultWorkflowTemplateId: { from: current, to: row.id } }, workflowName: row.name },
      alsoInvalidate: [{ type: 'workflow_template', id: row.id }, ...(current ? [{ type: 'workflow_template', id: current }] : [])],
    })
  })
  return { project: getProject(ctx, projectId) }
}
