import fs from 'node:fs'
import path from 'node:path'
import { APP_VERSION } from '../../shared/version'
import { currentSchemaVersion, openDatabase } from '../db/database'
import { OpsError } from './errors'
import { exportFileName } from './paths'

export const EXPORT_FORMAT = 'alice-export'
export const EXPORT_FORMAT_VERSION = 5

/** Streams a JSON document entity-by-entity so large workspaces never sit in memory at once. */
class JsonWriter {
  private fd: number
  private first: boolean[] = []

  constructor(file: string) {
    this.fd = fs.openSync(file, 'w')
  }
  raw(text: string) {
    fs.writeSync(this.fd, text)
  }
  openObject() {
    this.raw('{')
    this.first.push(true)
  }
  closeObject() {
    this.raw('}')
    this.first.pop()
  }
  private sep() {
    if (this.first[this.first.length - 1]) this.first[this.first.length - 1] = false
    else this.raw(',')
  }
  field(key: string, value: unknown) {
    this.sep()
    this.raw(`\n${JSON.stringify(key)}:${JSON.stringify(value)}`)
  }
  array(key: string, rows: Iterable<unknown>): number {
    this.sep()
    this.raw(`\n${JSON.stringify(key)}:[`)
    let n = 0
    for (const row of rows) {
      this.raw(`${n ? ',' : ''}\n${JSON.stringify(row)}`)
      n++
    }
    this.raw('\n]')
    return n
  }
  close() {
    fs.closeSync(this.fd)
  }
}

function frontMatter(data: Record<string, unknown>): string {
  // JSON เป็น YAML ที่ถูกต้อง จึงปลอดภัยกับอักขระพิเศษในชื่อเรื่อง
  return `---\n${Object.entries(data)
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
    .join('\n')}\n---\n\n`
}

const parseLabels = <T extends { labels?: string }>(row: T) => ({ ...row, labels: row.labels ? (JSON.parse(row.labels) as string[]) : [] })

function documentMetadata(db: ReturnType<typeof openDatabase>, documentId: string) {
  const tags = db.prepare('SELECT tag_text AS value FROM document_tags WHERE document_id = ? ORDER BY tag_key').all(documentId) as Array<{ value: string }>
  const keywords = db.prepare('SELECT keyword_text AS value FROM document_keywords WHERE document_id = ? ORDER BY keyword_key').all(documentId) as Array<{ value: string }>
  return { tags: tags.map((row) => row.value), searchKeywords: keywords.map((row) => row.value) }
}

export interface ExportSummary {
  dir: string
  counts: Record<string, number>
}

/**
 * Portable export: `workspace.json` with every supported entity (credentials and token hashes are
 * never exported) plus Markdown files for document bodies and task descriptions with comments.
 */
export function exportWorkspace(dbPath: string, outDir: string): ExportSummary {
  if (!fs.existsSync(dbPath)) throw new OpsError(`No database at ${dbPath}`)
  if (fs.existsSync(outDir) && fs.readdirSync(outDir).length > 0) throw new OpsError(`Export directory ${outDir} is not empty`)
  fs.mkdirSync(path.join(outDir, 'documents'), { recursive: true })
  fs.mkdirSync(path.join(outDir, 'tasks'), { recursive: true })
  const db = openDatabase(dbPath, { readonly: true })
  const counts: Record<string, number> = {}
  const json = new JsonWriter(path.join(outDir, 'workspace.json'))
  try {
    db.exec('BEGIN') // snapshot เดียวกันตลอดการ export
    const iter = <T extends Record<string, unknown> = Record<string, unknown>>(sql: string) => db.prepare(sql).iterate() as IterableIterator<T & Record<string, unknown>>
    json.openObject()
    json.field('format', EXPORT_FORMAT)
    json.field('formatVersion', EXPORT_FORMAT_VERSION)
    json.field('appVersion', APP_VERSION)
    json.field('schemaVersion', currentSchemaVersion(db))
    json.field('exportedAt', new Date().toISOString())
    json.field('workspace', db.prepare('SELECT id, name, created_at AS createdAt FROM workspaces').get())
    counts.actors = json.array(
      'actors',
      iter(`SELECT a.id, a.kind, a.display_name AS displayName, a.is_owner AS isOwner, c.username, a.created_at AS createdAt, a.deactivated_at AS deactivatedAt
            FROM actors a LEFT JOIN human_credentials c ON c.actor_id = a.id ORDER BY a.created_at, a.id`),
    )
    counts.projects = json.array(
      'projects',
      (function* () {
        for (const p of iter<{ labels: string }>(`SELECT id, system_key AS systemKey, name, description, labels, start_date AS startDate, target_date AS targetDate,
          default_workflow_template_id AS defaultWorkflowTemplateId, archived_at AS archivedAt, created_by AS createdBy,
          updated_by AS updatedBy, created_at AS createdAt, updated_at AS updatedAt FROM projects ORDER BY created_at, id`))
          yield parseLabels(p)
      })(),
    )
    counts.tasks = json.array(
      'tasks',
      (function* () {
        for (const t of iter<{ id: string; title: string; labels: string }>(`SELECT id, project_id AS projectId, parent_id AS parentId, title, description, status, priority, due_at AS dueAt,
          assignee_id AS assigneeId, labels, workflow_version_id AS workflowVersionId, completed_at AS completedAt, archived_at AS archivedAt,
          created_by AS createdBy, updated_by AS updatedBy, created_at AS createdAt, updated_at AS updatedAt FROM tasks ORDER BY created_at, id`))
          yield { ...parseLabels(t), markdown: `tasks/${exportFileName(t.title, t.id)}` }
      })(),
    )
    counts.taskBlockers = json.array('taskBlockers', iter('SELECT task_id AS taskId, blocker_id AS blockerId, created_by AS createdBy, created_at AS createdAt FROM task_blockers ORDER BY created_at, task_id, blocker_id'))
    counts.comments = json.array('comments', iter('SELECT id, task_id AS taskId, actor_id AS authorId, kind, body, created_at AS createdAt FROM comments ORDER BY created_at, id'))
    counts.documents = json.array(
      'documents',
      (function* () {
        for (const d of iter<{ id: string; title: string }>(`SELECT id, title, source_url AS sourceUrl, revision, knowledge_status AS status, owner_id AS ownerId,
          reviewed_at AS reviewedAt, reviewed_by AS reviewedBy, reviewed_revision AS reviewedRevision, archived_at AS archivedAt,
          created_by AS createdBy, updated_by AS updatedBy, created_at AS createdAt, updated_at AS updatedAt FROM documents ORDER BY created_at, id`))
          yield { ...d, ...documentMetadata(db, d.id), markdown: `documents/${exportFileName(d.title, d.id)}` }
      })(),
    )
    counts.documentRevisions = json.array(
      'documentRevisions',
      iter('SELECT id, document_id AS documentId, number, title, body, source_url AS sourceUrl, restored_from AS restoredFrom, created_by AS createdBy, created_at AS createdAt FROM document_revisions ORDER BY document_id, number'),
    )
    counts.taskDocuments = json.array('taskDocuments', iter('SELECT task_id AS taskId, document_id AS documentId, created_by AS createdBy, created_at AS createdAt FROM task_documents ORDER BY created_at, task_id'))
    counts.projectDocuments = json.array('projectDocuments', iter('SELECT project_id AS projectId, document_id AS documentId, created_by AS createdBy, created_at AS createdAt FROM project_documents ORDER BY created_at, project_id'))
    counts.documentTags = json.array('documentTags', iter('SELECT document_id AS documentId, tag_key AS tagKey, tag_text AS tag FROM document_tags ORDER BY document_id, tag_key'))
    counts.documentKeywords = json.array('documentKeywords', iter('SELECT document_id AS documentId, keyword_key AS keywordKey, keyword_text AS keyword FROM document_keywords ORDER BY document_id, keyword_key'))
    counts.documentRelations = json.array(
      'documentRelations',
      iter(`SELECT source_document_id AS sourceDocumentId, target_document_id AS targetDocumentId, relation_type AS type,
        created_by AS createdBy, created_at AS createdAt FROM document_relations ORDER BY source_document_id, target_document_id, relation_type`),
    )
    counts.knowledgeTopics = json.array('knowledgeTopics', iter(`SELECT id, project_id AS projectId, name, name_key AS nameKey, description, revision, archived_at AS archivedAt,
      created_by AS createdBy, updated_by AS updatedBy, created_at AS createdAt, updated_at AS updatedAt FROM knowledge_topics ORDER BY project_id, name_key, id`))
    counts.knowledgeTopicDocuments = json.array('knowledgeTopicDocuments', iter(`SELECT topic_id AS topicId, document_id AS documentId, order_key AS orderKey,
      created_by AS createdBy, updated_by AS updatedBy, created_at AS createdAt, updated_at AS updatedAt FROM knowledge_topic_documents ORDER BY topic_id, order_key, document_id`))
    counts.projectMembers = json.array('projectMembers', iter('SELECT project_id AS projectId, actor_id AS actorId, added_by AS addedBy, added_at AS addedAt FROM project_members ORDER BY project_id, added_at, actor_id'))
    counts.milestones = json.array('milestones', iter(`SELECT id, project_id AS projectId, title, due_date AS dueDate, completed_at AS completedAt, created_by AS createdBy,
      updated_by AS updatedBy, created_at AS createdAt, updated_at AS updatedAt FROM milestones ORDER BY project_id, created_at, id`))
    // Product Spec: เก็บแค่ชื่อ credential (เช่น "spec") ส่วน token อยู่ใน env ของ server เท่านั้น ไม่เคยอยู่ในฐานข้อมูล
    counts.specBindings = json.array('specBindings', iter(`SELECT project_id AS projectId, gitlab_project AS gitlabProject, spec_path AS specPath, default_branch AS defaultBranch,
      credential, updated_by AS updatedBy, updated_at AS updatedAt FROM project_spec_bindings ORDER BY project_id`))
    counts.specReaders = json.array('specReaders', iter('SELECT project_id AS projectId, actor_id AS actorId FROM project_spec_readers ORDER BY project_id, actor_id'))
    counts.workflowTemplates = json.array(
      'workflowTemplates',
      (function* () {
        for (const t of iter<{ draftGraph: string }>(`SELECT id, project_id AS projectId, name, description, draft_graph AS draftGraph, draft_revision AS draftRevision,
          created_by AS createdBy, updated_by AS updatedBy, created_at AS createdAt, updated_at AS updatedAt FROM workflow_templates ORDER BY created_at, id`))
          yield { ...t, draftGraph: JSON.parse(t.draftGraph) }
      })(),
    )
    counts.workflowTemplateVersions = json.array(
      'workflowTemplateVersions',
      (function* () {
        for (const v of iter<{ graph: string }>(`SELECT id, template_id AS templateId, version, name, graph, draft_revision AS draftRevision, published_by AS publishedBy,
          published_at AS publishedAt FROM workflow_template_versions ORDER BY template_id, version`))
          yield { ...v, graph: JSON.parse(v.graph) }
      })(),
    )
    counts.workflowTemplatePublishers = json.array('workflowTemplatePublishers', iter(`SELECT template_id AS templateId, actor_id AS actorId, added_by AS addedBy, added_at AS addedAt
      FROM workflow_template_publishers ORDER BY template_id, added_at, actor_id`))
    counts.workflowRuns = json.array('workflowRuns', (function* () {
      for (const r of iter<{ specGated: number }>(`SELECT id, project_id AS projectId, template_id AS templateId, version_id AS versionId, task_id AS taskId, status,
      current_node_id AS currentNodeId, spec_gated AS specGated, merged_mr_iid AS mergedMrIid, merge_commit_sha AS mergeCommitSha, merged_at AS mergedAt, merged_by AS mergedBy,
      live_at AS liveAt, live_note AS liveNote, live_by AS liveBy, created_by AS createdBy, created_at AS createdAt, updated_at AS updatedAt FROM workflow_runs ORDER BY created_at, id`))
        yield { ...r, specGated: r.specGated === 1 }
    })())
    counts.workflowRunSteps = json.array('workflowRunSteps', iter(`SELECT run_id AS runId, node_id AS nodeId, status, round, task_id AS taskId, last_assignee_id AS lastAssigneeId, updated_at AS updatedAt
      FROM workflow_run_steps ORDER BY run_id, node_id`))
    counts.workflowSpecSnapshots = json.array(
      'workflowSpecSnapshots',
      (function* () {
        for (const s of iter<{ files: string; mrDraft: number }>(`SELECT id, run_id AS runId, mr_iid AS mrIid, mr_title AS mrTitle, mr_url AS mrUrl, mr_draft AS mrDraft, mr_state AS mrState,
          source_branch AS sourceBranch, target_branch AS targetBranch, base_sha AS baseSha, head_sha AS headSha, files, created_by AS createdBy, created_at AS createdAt
          FROM workflow_run_spec_snapshots ORDER BY run_id, created_at, id`))
          yield { ...s, mrDraft: Boolean(s.mrDraft), files: JSON.parse(s.files) }
      })(),
    )
    counts.workflowStepDecisions = json.array('workflowStepDecisions', iter(`SELECT id, run_id AS runId, node_id AS nodeId, round, decision, snapshot_id AS snapshotId, head_sha AS headSha,
      evidence_commit_sha AS evidenceCommitSha, spec_unchanged_reason AS specUnchangedReason, note, decided_by AS decidedBy, decided_at AS decidedAt
      FROM workflow_step_decisions ORDER BY run_id, decided_at, id`))
    counts.activity = json.array(
      'activity',
      (function* () {
        for (const e of iter<{ data: string }>('SELECT id, actor_id AS actorId, verb, resource_type AS resourceType, resource_id AS resourceId, data, created_at AS createdAt FROM activity_events ORDER BY seq'))
          yield { ...e, data: JSON.parse(e.data) }
      })(),
    )
    json.closeObject()

    // Markdown: documents
    const docLinks = db.prepare(`SELECT 'task' AS type, task_id AS id FROM task_documents WHERE document_id = ? UNION ALL SELECT 'project', project_id FROM project_documents WHERE document_id = ?`)
    const relationsFor = db.prepare(`SELECT source_document_id AS sourceDocumentId, target_document_id AS targetDocumentId, relation_type AS type
      FROM document_relations WHERE source_document_id = ? OR target_document_id = ? ORDER BY source_document_id, target_document_id, relation_type`)
    for (const d of iter<{ id: string; title: string; body: string }>(`SELECT id, title, body, source_url, revision, knowledge_status, owner_id, reviewed_at, reviewed_by, reviewed_revision,
      archived_at, updated_at FROM documents ORDER BY id`)) {
      const links = docLinks.all(d.id, d.id) as Array<{ type: string; id: string }>
      const meta = {
        id: d.id,
        title: d.title,
        sourceUrl: d.source_url,
        revision: d.revision,
        status: d.knowledge_status,
        ownerId: d.owner_id,
        ...documentMetadata(db, d.id),
        reviewedAt: d.reviewed_at,
        reviewedBy: d.reviewed_by,
        reviewedRevision: d.reviewed_revision,
        archivedAt: d.archived_at,
        updatedAt: d.updated_at,
        links,
        relations: relationsFor.all(d.id, d.id),
      }
      fs.writeFileSync(path.join(outDir, 'documents', exportFileName(d.title, d.id)), frontMatter(meta) + d.body + (d.body.endsWith('\n') ? '' : '\n'))
    }
    // Markdown: tasks (description + comment thread)
    const commentsFor = db.prepare(`SELECT c.kind, c.body, c.created_at, a.display_name, a.kind AS actor_kind FROM comments c JOIN actors a ON a.id = c.actor_id WHERE c.task_id = ? ORDER BY c.created_at, c.id`)
    for (const t of iter<{ id: string; title: string; labels: string }>(`SELECT t.id, t.title, t.description, t.status, t.priority, t.due_at, t.labels, t.archived_at, t.project_id, p.name AS project
        FROM tasks t JOIN projects p ON p.id = t.project_id ORDER BY t.id`)) {
      const meta = { id: t.id, title: t.title, project: t.project, projectId: t.project_id, status: t.status, priority: t.priority, dueAt: t.due_at, labels: JSON.parse(t.labels), archivedAt: t.archived_at }
      let body = frontMatter(meta) + `# ${t.title}\n\n${t.description}\n`
      const comments = commentsFor.all(t.id) as Array<Record<string, string>>
      if (comments.length) {
        body += `\n## Comments\n`
        for (const c of comments) {
          body += `\n### ${c.display_name}${c.actor_kind === 'agent' ? ' (agent)' : ''} — ${c.created_at}${c.kind === 'completion_summary' ? ' — completion summary' : ''}\n\n${c.body}\n`
        }
      }
      fs.writeFileSync(path.join(outDir, 'tasks', exportFileName(t.title, t.id)), body)
    }
    db.exec('COMMIT')
  } finally {
    json.close()
    db.close()
  }
  fs.writeFileSync(path.join(outDir, 'README.md'), `# Alice export\n\n\`workspace.json\` holds all entities (format ${EXPORT_FORMAT} v${EXPORT_FORMAT_VERSION}). \`documents/\` and \`tasks/\` hold Markdown with JSON front matter. Credentials and tokens are not exported.\n`)
  return { dir: outDir, counts }
}
