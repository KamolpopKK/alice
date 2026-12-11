import { BASIC_WORKFLOW_NAME, basicWorkflowGraph } from '../../shared/workflows'
import type { DB } from '../db/database'
import { newId, nowIso } from '../ids'

/*
 * Every project has a Default workflow. A project starts with "Basic" (Start → End, published as
 * version 1 by the system), so its tasks behave like plain tasks until someone switches the Default.
 */

/**
 * Inserts Basic with its first version and makes it the project's Default. The caller records activity.
 * Basic is made by the system (no creator), so an untouched Basic never keeps a project from being purged.
 */
export function insertBasicWorkflow(db: DB, workspaceId: string, projectId: string, actorId: string | null, now: string): { templateId: string; versionId: string } {
  const templateId = newId('wft')
  const versionId = newId('wfv')
  const graph = JSON.stringify(basicWorkflowGraph())
  db.prepare(
    `INSERT INTO workflow_templates (id, workspace_id, project_id, name, description, draft_graph, draft_revision, created_by, updated_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
  ).run(templateId, workspaceId, projectId, BASIC_WORKFLOW_NAME, 'Tasks go straight from start to done.', graph, actorId, actorId, now, now)
  db.prepare('INSERT INTO workflow_template_versions (id, template_id, version, name, graph, draft_revision, published_by, published_at) VALUES (?, ?, 1, ?, ?, 1, NULL, ?)').run(
    versionId,
    templateId,
    BASIC_WORKFLOW_NAME,
    graph,
    now,
  )
  db.prepare('UPDATE projects SET default_workflow_template_id = ? WHERE id = ?').run(templateId, projectId)
  return { templateId, versionId }
}

/**
 * Brings older data up to the single-task workflow model. Idempotent; runs at every boot inside the
 * workspace transaction. Projects without a Default get Basic.
 */
export function ensureWorkflowDefaults(db: DB, workspaceId: string): void {
  // ฐานข้อมูลที่ยังไม่ถึง migration 37 (เช่นระหว่างทดสอบการอัปเกรด) ยังไม่มีคอลัมน์ให้เติม
  const columns = db.prepare(`SELECT name FROM pragma_table_info('projects')`).all() as Array<{ name: string }>
  if (!columns.some((c) => c.name === 'default_workflow_template_id')) return
  const projects = db.prepare('SELECT id FROM projects WHERE workspace_id = ? AND default_workflow_template_id IS NULL').all(workspaceId) as Array<{ id: string }>
  for (const p of projects) {
    const now = nowIso()
    const { templateId } = insertBasicWorkflow(db, workspaceId, p.id, null, now)
    db.prepare(
      `INSERT INTO activity_events (id, workspace_id, actor_id, verb, resource_type, resource_id, data, created_at)
       VALUES (?, ?, NULL, 'workflow_template.created', 'workflow_template', ?, ?, ?)`,
    ).run(newId('act'), workspaceId, templateId, JSON.stringify({ name: BASIC_WORKFLOW_NAME, projectId: p.id, system: true, default: true }), now)
  }
}
