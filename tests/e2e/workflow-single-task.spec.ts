import { expect, signIn, test } from './fixtures'

/*
 * One task through its workflow: created on the project Default, finished step by step from the task
 * page, sent back by a review and approved, without a single step subtask.
 */
test('one task goes through its Default workflow, a review sends it back and approval finishes it', async ({ app, owner, page }) => {
  const V1 = '/client/v1'
  const me = (await owner.get<{ actor: { id: string } }>(`${V1}/auth/me`)).body.actor
  const project = (await owner.post<{ project: { id: string } }>(`${V1}/projects`, { name: 'Wallets' })).body.project
  const template = (await owner.post<{ template: { id: string } }>(`${V1}/projects/${project.id}/workflow-templates`, { name: 'Delivery' })).body.template
  const base = { assigneeId: null, skill: null, evidence: [], approverIds: [] }
  await owner.put(`${V1}/workflow-templates/${template.id}/draft`, {
    baseRevision: 1,
    graph: {
      nodes: [
        { ...base, id: 'start', kind: 'start', title: 'Start', position: { x: 0, y: 0 } },
        { ...base, id: 'spec', kind: 'step', title: 'Spec', skill: 'alice-spec', evidence: ['Spec MR link'], assigneeId: me.id, position: { x: 240, y: 0 } },
        { ...base, id: 'review', kind: 'step', title: 'Review', approverIds: [me.id], position: { x: 480, y: 0 } },
        { ...base, id: 'build', kind: 'step', title: 'Build', position: { x: 720, y: 0 } },
        { ...base, id: 'end', kind: 'end', title: 'End', position: { x: 960, y: 0 } },
      ],
      edges: [
        { from: 'start', to: 'spec', kind: 'next' },
        { from: 'spec', to: 'review', kind: 'next' },
        { from: 'review', to: 'build', kind: 'next' },
        { from: 'build', to: 'end', kind: 'next' },
        { from: 'review', to: 'spec', kind: 'request_changes' },
      ],
    },
  })
  await owner.post(`${V1}/workflow-templates/${template.id}/publish`, { draftRevision: 2 })
  await signIn(page, app)

  // ตั้ง Delivery เป็น Default แล้วสร้าง task โดยไม่ต้องเลือก
  await page.goto(`${app.url}/projects/${project.id}?tab=workflows`)
  await page.getByRole('button', { name: 'Make Delivery the default workflow' }).click()
  await expect(page.getByRole('list', { name: 'Workflow templates' }).getByRole('listitem').filter({ hasText: 'Delivery' })).toContainText('Default')
  await page.goto(`${app.url}/tasks/new?projectId=${project.id}`)
  await expect(page.getByLabel('Workflow').locator('option:checked')).toHaveText('Delivery (default)')
  await page.getByLabel('Title').fill('Store credit')
  await page.getByRole('button', { name: 'Create task' }).click()
  await expect(page.getByRole('heading', { name: 'Store credit', level: 1 })).toBeVisible()
  const taskUrl = page.url()

  const section = page.getByRole('region', { name: 'Workflow' })
  await expect(section).toContainText('Now at “Spec”, step 1 of 3.')
  await expect(section).toContainText('alice-spec')
  await expect(section).toContainText('Spec MR link')

  const finish = async (label: string, summary: string) => {
    await page.getByRole('button', { name: label }).click()
    await page.getByLabel('What was done in this step (optional)').fill(summary)
    await page.getByRole('button', { name: label }).click()
  }
  await finish('Finish Spec →', 'Spec MR !1')
  await expect(section).toContainText('Now at “Review”, step 2 of 3.')
  await expect(page.getByRole('button', { name: /^Finish/ })).toHaveCount(0)

  // รีวิวบนหน้า task: ขอแก้ → กลับไปที่ Spec รอบ 2 พร้อมเหตุผลเป็น comment
  await section.getByLabel('Note (optional)').fill('Add refund rules')
  await section.getByRole('button', { name: 'Request changes' }).click()
  await expect(section).toContainText('Now at “Spec”, step 1 of 3, round 2.')
  await expect(page.getByText('Add refund rules').first()).toBeVisible()

  await finish('Finish Spec →', 'Refund rules added')
  await expect(section).toContainText('Now at “Review”, step 2 of 3, round 2.')
  await section.getByRole('button', { name: 'Approve' }).click()
  await expect(section).toContainText('Now at “Build”, step 3 of 3.')

  // บอร์ดแสดงขั้นปัจจุบัน แล้วปิดงานด้วยขั้นสุดท้าย
  await page.goto(`${app.url}/projects/${project.id}`)
  await expect(page.getByText('Build · 3/3').first()).toBeVisible()
  await page.goto(taskUrl)
  await finish('Finish Build and complete', 'Shipped')
  await expect(section).toContainText('Workflow finished.')

  const task = (await owner.get<{ task: { id: string; status: string; childCount: number; workflow: { runStatus: string } } }>(`${V1}/tasks/${taskUrl.split('/').pop()}`)).body.task
  expect(task).toMatchObject({ status: 'done', childCount: 0, workflow: { runStatus: 'done' } })
})
