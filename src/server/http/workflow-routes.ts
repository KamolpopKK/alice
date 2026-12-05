import type { FastifyInstance } from 'fastify'
import * as z from 'zod'
import { idSchema } from '../../shared/contracts'
import { createWorkflowTemplateInput, publishWorkflowTemplateInput, saveWorkflowDraftInput, setWorkflowPublishersInput, startWorkflowRunInput } from '../../shared/workflows'
import type { AppContext } from '../context'
import {
  createWorkflowTemplate,
  getWorkflowTemplate,
  getWorkflowVersion,
  listWorkflowTemplates,
  publishWorkflowTemplate,
  saveWorkflowDraft,
  setWorkflowPublishers,
} from '../domain/workflows'
import { getTaskWorkflow, getWorkflowRun, listWorkflowRuns, startWorkflowRun } from '../domain/workflow-runs'
import { requireAuth } from './auth'
import { parse } from './validate'

const idParam = z.object({ id: idSchema })

/** Workflow templates (capability `workflow-templates`): Client API only. */
export function registerWorkflowRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/projects/:id/workflow-templates', async (req) => {
    requireAuth(req)
    return { items: listWorkflowTemplates(ctx, parse(idParam, req.params).id) }
  })
  app.post('/projects/:id/workflow-templates', async (req, reply) =>
    reply.status(201).send(createWorkflowTemplate(ctx, requireAuth(req), parse(idParam, req.params).id, parse(createWorkflowTemplateInput, req.body))),
  )
  app.get('/workflow-templates/:id', async (req) => ({ template: getWorkflowTemplate(ctx, requireAuth(req), parse(idParam, req.params).id) }))
  app.put('/workflow-templates/:id/draft', async (req) => saveWorkflowDraft(ctx, requireAuth(req), parse(idParam, req.params).id, parse(saveWorkflowDraftInput, req.body)))
  app.post('/workflow-templates/:id/publish', async (req, reply) => {
    const result = publishWorkflowTemplate(ctx, requireAuth(req), parse(idParam, req.params).id, parse(publishWorkflowTemplateInput, req.body).draftRevision)
    return reply.status(result.created ? 201 : 200).send(result)
  })
  app.get('/workflow-templates/:id/versions/:version', async (req) => {
    requireAuth(req)
    const { id, version } = parse(z.object({ id: idSchema, version: z.coerce.number().int().min(1) }), req.params)
    return { version: getWorkflowVersion(ctx, id, version) }
  })
  app.put('/workflow-templates/:id/publishers', async (req) => setWorkflowPublishers(ctx, requireAuth(req), parse(idParam, req.params).id, parse(setWorkflowPublishersInput, req.body)))

  // ---- runs (capability `workflow-runs`) ----
  app.get('/workflow-templates/:id/runs', async (req) => {
    requireAuth(req)
    return { items: listWorkflowRuns(ctx, parse(idParam, req.params).id) }
  })
  app.post('/workflow-templates/:id/runs', async (req, reply) => {
    const result = startWorkflowRun(ctx, requireAuth(req), parse(idParam, req.params).id, parse(startWorkflowRunInput, req.body))
    return reply.status(result.created ? 201 : 200).send(result)
  })
  app.get('/workflow-runs/:id', async (req) => {
    requireAuth(req)
    return { run: getWorkflowRun(ctx, parse(idParam, req.params).id) }
  })
  app.get('/tasks/:id/workflow', async (req) => {
    requireAuth(req)
    return getTaskWorkflow(ctx, parse(idParam, req.params).id)
  })
}
