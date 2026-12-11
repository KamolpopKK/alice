import path from 'node:path'
import { expect, it } from 'vitest'
import { tempDataDir } from '../helpers/app'
import { migrate, openDatabase, type DB } from '../../src/server/db/database'
import { MIGRATIONS } from '../../src/server/db/migrations'
import { ensureWorkspace } from '../../src/server/domain/workspace'

/*
 * Runs from before the single-task model opened a subtask per step. Boot moves each active run onto its
 * own task at the step it had reached, archives the step tasks and keeps the history.
 */

const NOW = '2026-11-01T00:00:00.000Z'
const step = (id: string, title: string, extra: Record<string, unknown> = {}) => ({
  id,
  kind: 'step',
  title,
  position: { x: 0, y: 0 },
  assigneeId: null,
  skill: null,
  evidence: [],
  approverIds: [],
  ...extra,
})
const GRAPH = {
  nodes: [
    { ...step('start', 'Start'), kind: 'start' },
    step('spec', 'Write the spec'),
    step('review', 'Review', { approverIds: ['usr_owner'] }),
    step('build', 'Implement'),
    { ...step('end', 'End'), kind: 'end' },
  ],
  edges: [
    { from: 'start', to: 'spec', kind: 'next' },
    { from: 'spec', to: 'review', kind: 'next' },
    { from: 'review', to: 'build', kind: 'next' },
    { from: 'build', to: 'end', kind: 'next' },
    { from: 'review', to: 'spec', kind: 'request_changes' },
  ],
}

/** Seeds a workspace as the old model left it: one active run at "Implement", one finished run. */
function seedOldModel(db: DB): void {
  const run = (sql: string, ...args: unknown[]) => db.prepare(sql).run(...args)
  run("INSERT INTO workspaces(id,name,created_at) VALUES('wsp_up','Up',?)", NOW)
  run("INSERT INTO installation(key,value) VALUES('workspace_id','wsp_up')")
  run("INSERT INTO projects(id,workspace_id,name,description,labels,created_at,updated_at) VALUES('prj_up','wsp_up','Checkout','','[]',?,?)", NOW, NOW)
  for (const [id, kind, name] of [
    ['usr_owner', 'human', 'Owner'],
    ['agt_dev', 'agent', 'Dev'],
  ]) {
    run("INSERT INTO actors(id,workspace_id,kind,display_name,is_owner,created_at,updated_at) VALUES(?,'wsp_up',?,?,?,?,?)", id, kind, name, id === 'usr_owner' ? 1 : 0, NOW, NOW)
  }
  const task = (id: string, title: string, status: string, assignee: string | null, parent: string | null = null) =>
    run(
      "INSERT INTO tasks(id,workspace_id,project_id,parent_id,title,description,status,priority,priority_rank,labels,assignee_id,created_by,updated_by,created_at,updated_at) VALUES(?,'wsp_up','prj_up',?,?,'',?,'none',0,'[]',?,'usr_owner','usr_owner',?,?)",
      id,
      parent,
      title,
      status,
      assignee,
      NOW,
      NOW,
    )
  run(
    "INSERT INTO workflow_templates(id,workspace_id,project_id,name,description,draft_graph,draft_revision,created_by,updated_by,created_at,updated_at) VALUES('wft_up','wsp_up','prj_up','Feature','',?,2,'usr_owner','usr_owner',?,?)",
    JSON.stringify(GRAPH),
    NOW,
    NOW,
  )
  run("INSERT INTO workflow_template_versions(id,template_id,version,name,graph,draft_revision,published_by,published_at) VALUES('wfv_up','wft_up',1,'Feature',?,2,'usr_owner',?)", JSON.stringify(GRAPH), NOW)

  // run ที่ยังเดินอยู่: spec กับ review จบแล้ว, Implement กำลังทำโดย Dev
  task('tsk_feature', 'Wallets', 'in_progress', 'usr_owner')
  task('tsk_spec', 'Write the spec', 'done', 'usr_owner', 'tsk_feature')
  task('tsk_review', 'Review', 'done', 'usr_owner', 'tsk_feature')
  task('tsk_build', 'Implement', 'in_progress', 'agt_dev', 'tsk_feature')
  run("INSERT INTO workflow_runs(id,workspace_id,project_id,template_id,version_id,task_id,status,current_node_id,created_by,created_at,updated_at) VALUES('wfr_active','wsp_up','prj_up','wft_up','wfv_up','tsk_feature','active','build','usr_owner',?,?)", NOW, NOW)
  for (const [node, status, round, taskId] of [
    ['spec', 'done', 1, 'tsk_spec'],
    ['review', 'done', 1, 'tsk_review'],
    ['build', 'in_progress', 1, 'tsk_build'],
  ] as const) {
    run('INSERT INTO workflow_run_steps(run_id,node_id,status,round,task_id,updated_at) VALUES(?,?,?,?,?,?)', 'wfr_active', node, status, round, taskId, NOW)
  }
  run("INSERT INTO workflow_step_decisions(id,workspace_id,run_id,node_id,round,decision,decided_by,decided_at) VALUES('wsd_up','wsp_up','wfr_active','review',1,'approved','usr_owner',?)", NOW)

  // run ที่จบแล้ว: งานหลักคงเดิม ส่วน task ของขั้นถูกเก็บเข้าคลัง
  task('tsk_old', 'Gift cards', 'done', 'usr_owner')
  task('tsk_old_spec', 'Write the spec', 'done', 'usr_owner', 'tsk_old')
  run("INSERT INTO workflow_runs(id,workspace_id,project_id,template_id,version_id,task_id,status,current_node_id,created_by,created_at,updated_at) VALUES('wfr_done','wsp_up','prj_up','wft_up','wfv_up','tsk_old','done',NULL,'usr_owner',?,?)", NOW, NOW)
  run("INSERT INTO workflow_run_steps(run_id,node_id,status,round,task_id,updated_at) VALUES('wfr_done','spec','done',1,'tsk_old_spec',?)", NOW)
}

/** Everything the upgrade may touch, with clock columns left out so two runs compare equal. */
function snapshot(db: DB) {
  return {
    tasks: db.prepare('SELECT id, status, assignee_id, archived_at IS NOT NULL AS archived, workflow_version_id IS NOT NULL AS bound FROM tasks ORDER BY id').all(),
    steps: db.prepare('SELECT run_id, node_id, status, round, task_id, last_assignee_id FROM workflow_run_steps ORDER BY run_id, node_id').all(),
    runs: db.prepare('SELECT id, status, current_node_id, task_id FROM workflow_runs ORDER BY id').all(),
    decisions: db.prepare('SELECT id, node_id, round, decision FROM workflow_step_decisions ORDER BY id').all(),
    templates: db.prepare('SELECT name FROM workflow_templates ORDER BY name').all(),
    activity: db.prepare(`SELECT verb, resource_id, json_extract(data, '$.source') AS source FROM activity_events ORDER BY resource_id, verb`).all(),
  }
}

function upgrade(file: string): ReturnType<typeof snapshot> {
  const db = openDatabase(file)
  migrate(db)
  ensureWorkspace(db)
  const first = snapshot(db)
  ensureWorkspace(db)
  expect(snapshot(db)).toEqual(first)
  db.close()
  return first
}

it('moves an old run onto its own task at the step it reached, archives the step tasks and keeps history', async () => {
  const dir = tempDataDir('workflow-upgrade')
  const file = path.join(dir, 'alice.db')
  const old = openDatabase(file)
  migrate(old, MIGRATIONS.slice(0, 36))
  seedOldModel(old)
  // สำรองไว้ก่อนอัปเกรด เหมือน backup ก่อน migrate
  const backup = path.join(dir, 'backup.db')
  await old.backup(backup)
  old.close()

  const after = upgrade(file)
  const task = (id: string) => (after.tasks as Array<{ id: string; status: string; assignee_id: string | null; archived: number; bound: number }>).find((t) => t.id === id)!
  // งานหลักอยู่ที่ขั้น Implement ด้วยสถานะและคนถือของขั้นนั้น
  expect(task('tsk_feature')).toMatchObject({ status: 'in_progress', assignee_id: 'agt_dev', archived: 0, bound: 1 })
  expect(task('tsk_old')).toMatchObject({ status: 'done', assignee_id: 'usr_owner', archived: 0 })
  for (const id of ['tsk_spec', 'tsk_review', 'tsk_build', 'tsk_old_spec']) expect(task(id)).toMatchObject({ archived: 1 })
  expect(after.tasks).toHaveLength(6)
  // แถวของขั้นเก็บ task เดิมไว้เป็นประวัติ และจำคนถือขั้นเพื่อส่งงานคืน
  expect(after.steps).toEqual([
    { run_id: 'wfr_active', node_id: 'build', status: 'in_progress', round: 1, task_id: 'tsk_build', last_assignee_id: 'agt_dev' },
    { run_id: 'wfr_active', node_id: 'review', status: 'done', round: 1, task_id: 'tsk_review', last_assignee_id: 'usr_owner' },
    { run_id: 'wfr_active', node_id: 'spec', status: 'done', round: 1, task_id: 'tsk_spec', last_assignee_id: 'usr_owner' },
    { run_id: 'wfr_done', node_id: 'spec', status: 'done', round: 1, task_id: 'tsk_old_spec', last_assignee_id: 'usr_owner' },
  ])
  expect(after.runs).toEqual([
    { id: 'wfr_active', status: 'active', current_node_id: 'build', task_id: 'tsk_feature' },
    { id: 'wfr_done', status: 'done', current_node_id: null, task_id: 'tsk_old' },
  ])
  expect(after.decisions).toEqual([{ id: 'wsd_up', node_id: 'review', round: 1, decision: 'approved' }])
  // Basic ของ Checkout และของโปรเจกต์ Untitled
  expect(after.templates).toEqual([{ name: 'Basic' }, { name: 'Basic' }, { name: 'Feature' }])
  expect(after.activity).toEqual(
    expect.arrayContaining([
      { verb: 'task.updated', resource_id: 'tsk_feature', source: 'workflow-upgrade' },
      { verb: 'task.archived', resource_id: 'tsk_build', source: 'workflow-upgrade' },
      { verb: 'task.archived', resource_id: 'tsk_old_spec', source: 'workflow-upgrade' },
    ]),
  )

  // backup ที่ทำก่อนอัปเกรด กู้แล้วอัปเกรดได้ผลเดียวกัน (ยกเว้น id ที่สุ่มใหม่ของ Basic)
  const restored = upgrade(backup)
  expect(restored.tasks).toEqual(after.tasks)
  expect(restored.steps).toEqual(after.steps)
  expect(restored.runs).toEqual(after.runs)
  expect(restored.decisions).toEqual(after.decisions)
})
