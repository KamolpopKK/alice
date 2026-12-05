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
