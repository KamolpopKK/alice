import { expect, signIn, test } from './fixtures'

test('member creates, edits, archives and restores a project', async ({ app, owner: _owner, page }) => {
  void _owner
  await signIn(page, app)
  await page.getByRole('link', { name: 'Projects' }).click()
  await expect(page.getByRole('link', { name: 'Untitled' })).toBeVisible()

  await page.getByRole('button', { name: 'New project' }).click()
  await page.getByLabel('Project name').fill('Launch site')
  await page.getByLabel('Description (Markdown)').fill('## Goal\n\nShip **v1**')
  await page.getByLabel('Labels').fill('web, launch')
  await page.getByRole('button', { name: 'Create project' }).click()
  await expect(page.getByRole('heading', { name: 'Launch site' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Goal' })).toBeVisible()
  await expect(page.locator('strong', { hasText: 'v1' })).toBeVisible()

  await page.getByRole('button', { name: 'Edit' }).click()
  await page.getByLabel('Project name').fill('Launch website')
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('heading', { name: 'Launch website' })).toBeVisible()

  await page.getByRole('button', { name: 'Archive' }).click()
  await expect(page.getByText('archived', { exact: true })).toBeVisible()
  await page.getByRole('link', { name: 'Projects' }).click()
  await expect(page.getByRole('link', { name: 'Launch website' })).toHaveCount(0)
  await page.getByRole('radio', { name: 'Archived' }).click()
  await page.getByRole('link', { name: 'Launch website' }).click()
  await page.getByRole('button', { name: 'Restore' }).click()
  await expect(page.getByRole('button', { name: 'Archive' })).toBeVisible()
})

test('the Untitled project cannot be renamed or archived from the UI', async ({ app, owner: _owner, page }) => {
  void _owner
  await signIn(page, app)
  await page.goto(`${app.url}/projects`)
  await page.getByRole('link', { name: 'Untitled' }).click()
  await expect(page.getByRole('button', { name: 'Archive' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Edit' }).click()
  await expect(page.getByLabel('Project name')).toBeDisabled()
})

test('owner builds and publishes a workflow template on the canvas and by keyboard', async ({ app, owner, page }) => {
  const project = (await owner.post<{ project: { id: string } }>('/client/v1/projects', { name: 'Checkout' })).body.project
  await signIn(page, app)
  await page.goto(`${app.url}/projects/${project.id}?tab=workflows`)
  await page.getByRole('button', { name: 'New workflow template' }).click()
  await page.getByLabel('Template name').fill('Feature delivery')
  await page.getByRole('button', { name: 'Create and open' }).click()
  await expect(page.getByRole('heading', { name: 'Feature delivery' })).toBeVisible()
  await expect(page.getByText('Ready to publish')).toBeVisible()

  // แป้นพิมพ์: เพิ่มขั้น แทรก ตั้งชื่อ และสลับลำดับจากรายการขั้น
  const steps = page.getByRole('region', { name: 'Steps in order' })
  await steps.getByRole('button', { name: 'Add step' }).click()
  await page.getByLabel('Title').fill('Review')
  await steps.getByRole('button', { name: 'Insert a step after Start' }).click()
  await page.getByLabel('Title').fill('Write spec')
  await expect(steps.getByRole('listitem')).toHaveText([/Start: Start/, /Step: Write spec/, /Step: Step 1/, /Step: Review/, /End: End/])
  await steps.getByRole('button', { name: 'Move Review earlier' }).click()
  await expect(steps.getByRole('listitem')).toHaveText([/Start: Start/, /Step: Write spec/, /Step: Review/, /Step: Step 1/, /End: End/])

  // ลากเส้น Request changes จาก Review ไป Step 1 (ไปข้างหน้า) ระบบต้องชี้ว่าเส้นนี้ต้องแก้
  const canvas = page.getByRole('region', { name: 'Workflow canvas' })
  await canvas.getByRole('radio', { name: 'Request changes' }).click()
  const handle = canvas.getByRole('button', { name: 'Connect from Review' })
  const target = canvas.getByRole('button', { name: 'Step: Step 1' })
  await handle.hover()
  await page.mouse.down()
  await target.hover()
  await target.hover({ position: { x: 20, y: 20 } })
  await page.mouse.up()
  await expect(page.getByText('1 problem to fix before publishing')).toBeVisible()
  await expect(page.getByText('Request changes from "Review" must go back to an earlier step')).toBeVisible()

  // ใช้คีย์บอร์ดต่อเส้นใหม่บน canvas: Enter ที่ handle แล้ว Enter ที่ node ปลายทาง
  await handle.focus()
  await page.keyboard.press('Enter')
  await canvas.getByRole('button', { name: 'Step: Write spec' }).focus()
  await page.keyboard.press('Enter')
  await expect(page.getByText('Ready to publish')).toBeVisible()

  // ลาก node ไปที่ใหม่ ตำแหน่งถูกบันทึกกับ draft
  const node = canvas.getByRole('button', { name: 'Step: Write spec' })
  await node.scrollIntoViewIfNeeded()
  const before = (await node.boundingBox())!
  await page.mouse.move(before.x + 40, before.y + 30)
  await page.mouse.down()
  await page.mouse.move(before.x + 40, before.y + 130, { steps: 5 })
  await page.mouse.up()
  expect((await node.boundingBox())!.y).toBeGreaterThan(before.y + 80)

  await page.getByRole('button', { name: 'Save draft' }).click()
  await expect(page.getByText('Draft saved (revision 2)')).toBeVisible()
  await page.getByRole('button', { name: 'Publish' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Publish' }).click()
  await expect(page.getByText('Published version 1').first()).toBeVisible()

  const saved = (await owner.get<{ template: { graph: { nodes: Array<{ title: string; position: { y: number } }>; edges: Array<{ kind: string; from: string; to: string }> } } }>(
    `/client/v1/workflow-templates/${page.url().split('/').pop()}`,
  )).body.template
  expect(saved.graph.nodes.map((n) => n.title)).toEqual(expect.arrayContaining(['Write spec', 'Review', 'Step 1']))
  expect(saved.graph.edges.filter((e) => e.kind === 'request_changes')).toHaveLength(1)
  expect(saved.graph.nodes.find((n) => n.title === 'Write spec')!.position.y).toBeGreaterThan(50)
})

test('new tasks follow the Default unless another workflow is chosen, and the Default can be switched', async ({ app, owner, page }) => {
  const V1 = '/client/v1'
  const project = (await owner.post<{ project: { id: string } }>(`${V1}/projects`, { name: 'Ledger' })).body.project
  const hotfix = (await owner.post<{ template: { id: string; draftRevision: number } }>(`${V1}/projects/${project.id}/workflow-templates`, { name: 'Hotfix' })).body.template
  await signIn(page, app)

  // มี workflow ให้เลือกตัวเดียว: ไม่ต้องแสดงช่อง
  await page.goto(`${app.url}/tasks/new?projectId=${project.id}`)
  await expect(page.getByLabel('Title')).toBeVisible()
  await expect(page.getByLabel('Workflow')).toHaveCount(0)

  await owner.post(`${V1}/workflow-templates/${hotfix.id}/publish`, { draftRevision: hotfix.draftRevision })
  await page.goto(`${app.url}/tasks/new?projectId=${project.id}`)
  const workflow = page.getByLabel('Workflow')
  await expect(workflow.locator('option:checked')).toHaveText('Basic (default)')
  await page.getByLabel('Title').fill('Fix rounding')
  await workflow.focus()
  await workflow.selectOption({ label: 'Hotfix' })
  await page.getByRole('button', { name: 'Create task' }).click()
  await expect(page.getByRole('heading', { name: 'Fix rounding', level: 1 })).toBeVisible()
  const created = (await owner.get<{ items: Array<{ title: string; workflow: { name: string } }> }>(`${V1}/tasks?projectId=${project.id}`)).body.items
  expect(created.find((t) => t.title === 'Fix rounding')!.workflow.name).toBe('Hotfix')

  // สลับ Default จากแท็บ Workflows ด้วยแป้นพิมพ์
  await page.goto(`${app.url}/projects/${project.id}?tab=workflows`)
  const list = page.getByRole('list', { name: 'Workflow templates' })
  await expect(list.getByRole('listitem').filter({ hasText: 'Basic' })).toContainText('Default')
  const make = page.getByRole('button', { name: 'Make Hotfix the default workflow' })
  await make.focus()
  await page.keyboard.press('Enter')
  await expect(list.getByRole('listitem').filter({ hasText: 'Hotfix' })).toContainText('Default')
  await expect(page.getByRole('button', { name: 'Make Basic the default workflow' })).toBeVisible()
  await page.goto(`${app.url}/tasks/new?projectId=${project.id}`)
  await expect(page.getByLabel('Workflow').locator('option:checked')).toHaveText('Hotfix (default)')
})

test('a task follows a published workflow and its run shows the current and locked steps', async ({ app, owner, page }) => {
  const V1 = '/client/v1'
  const project = (await owner.post<{ project: { id: string } }>(`${V1}/projects`, { name: 'Payments' })).body.project
  const template = (await owner.post<{ template: { id: string } }>(`${V1}/projects/${project.id}/workflow-templates`, { name: 'Feature delivery' })).body.template
  const base = { position: { x: 0, y: 0 }, assigneeId: null, skill: null, evidence: [], approverIds: [] }
  await owner.put(`${V1}/workflow-templates/${template.id}/draft`, {
    baseRevision: 1,
    graph: {
      nodes: [
        { ...base, id: 'start', kind: 'start', title: 'Start' },
        { ...base, id: 'spec', kind: 'step', title: 'Write the spec', evidence: ['Spec diff'], position: { x: 240, y: 0 } },
        { ...base, id: 'build', kind: 'step', title: 'Implement', position: { x: 480, y: 0 } },
        { ...base, id: 'end', kind: 'end', title: 'End', position: { x: 720, y: 0 } },
      ],
      edges: [
        { from: 'start', to: 'spec', kind: 'next' },
        { from: 'spec', to: 'build', kind: 'next' },
        { from: 'build', to: 'end', kind: 'next' },
      ],
    },
  })
  await owner.post(`${V1}/workflow-templates/${template.id}/publish`, { draftRevision: 2 })
  const task = (await owner.post<{ task: { id: string } }>(`${V1}/tasks`, { title: 'Refunds', projectId: project.id, status: 'ready', workflowTemplateId: template.id })).body.task

  await signIn(page, app)
  await page.goto(`${app.url}/tasks/${task.id}`)
  const section = page.getByRole('region', { name: 'Workflow' })
  await expect(section.getByText('Follows')).toBeVisible()
  await expect(section.getByRole('listitem')).toHaveText([/Write the spec\s*Ready/, /Implement\s*Locked/])

  await section.getByRole('link', { name: 'Feature delivery' }).click()
  await expect(page.getByRole('heading', { name: 'Feature delivery for “Refunds”' })).toBeVisible()
  await expect(page.getByText('Now at “Write the spec” (ready)')).toBeVisible()
  const steps = page.getByRole('table', { name: 'Steps of this run' })
  await expect(steps.getByRole('row', { name: /Implement/ })).toContainText('Waiting for “Write the spec” to finish')
  await steps.getByRole('button', { name: 'Implement' }).click()
  const details = page.getByRole('complementary', { name: 'Step details' })
  await expect(details.getByRole('heading', { name: 'Implement' })).toBeVisible()
  await expect(details).toContainText('The task reaches it when the step before it is done')
  await page.getByRole('region', { name: 'Workflow run' }).getByRole('button', { name: 'Step: Write the spec' }).click()
  await expect(details).toContainText('Spec diff')
  await details.getByRole('link', { name: 'Refunds' }).click()
  await expect(page.getByRole('heading', { name: 'Refunds', level: 1 })).toBeVisible()

  // ทำงานแต่ละขั้นจากหน้า task: ขั้นปัจจุบันบอกหลักฐาน แล้วปุ่ม Finish พา task เดิมไปขั้นถัดไป
  await expect(section).toContainText('Now at “Write the spec”, step 1 of 2.')
  await expect(section).toContainText('Spec diff')
  await page.getByRole('button', { name: 'Finish Write the spec →' }).click()
  await page.getByLabel('What was done in this step (optional)').fill('Spec drafted')
  await page.getByRole('button', { name: 'Finish Write the spec →' }).click()
  await expect(section).toContainText('Now at “Implement”, step 2 of 2.')
  await expect(section.getByRole('listitem')).toHaveText([/Write the spec\s*Done/, /Implement\s*Ready/])
  await expect(page.getByRole('button', { name: 'Finish Implement and complete' })).toBeVisible()

  // บอร์ดและรายการแสดงป้ายขั้น
  await page.goto(`${app.url}/projects/${project.id}`)
  await expect(page.getByText('Implement · 2/2').first()).toBeVisible()
})
