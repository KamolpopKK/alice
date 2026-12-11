import type { FastifyInstance } from 'fastify'
import * as z from 'zod'
import { idSchema } from '../../shared/contracts'
import { markLiveInput, markMergedInput, decideWorkflowStepInput, createWorkflowTemplateInput, publishWorkflowTemplateInput, saveWorkflowDraftInput, setWorkflowPublishersInput, setDefaultWorkflowInput, startWorkflowRunInput } from '../../shared/workflows'
import type { AppContext } from '../context'
import {
  createWorkflowTemplate,
  getWorkflowTemplate,
  getWorkflowVersion,
  listWorkflowTemplates,
  publishWorkflowTemplate,
  saveWorkflowDraft,
  setDefaultWorkflow,
  setWorkflowPublishers,
} from '../domain/workflows'
import { getTaskWorkflow, getWorkflowRun, listWorkflowRuns, startWorkflowRun } from '../domain/workflow-runs'
import { decideWorkflowStep } from '../domain/workflow-gate'
import { markRunLive, markRunMerged } from '../domain/workflow-delivery'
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
  app.put('/projects/:id/default-workflow', async (req) => setDefaultWorkflow(ctx, requireAuth(req), parse(idParam, req.params).id, parse(setDefaultWorkflowInput, req.body)))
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
  app.post('/workflow-runs/:id/steps/:nodeId/decision', async (req, reply) => {
    const { id, nodeId } = parse(z.object({ id: idSchema, nodeId: z.string().trim().min(1).max(64) }), req.params)
    const result = await decideWorkflowStep(ctx, requireAuth(req), id, nodeId, parse(decideWorkflowStepInput, req.body))
    return reply.status(result.created ? 201 : 200).send(result)
  })
  app.post('/workflow-runs/:id/merged', async (req, reply) => {
    const result = await markRunMerged(ctx, requireAuth(req), parse(idParam, req.params).id, parse(markMergedInput, req.body).mergeRequestIid)
    return reply.status(result.created ? 201 : 200).send(result)
  })
  app.post('/workflow-runs/:id/live', async (req, reply) => {
    const result = markRunLive(ctx, requireAuth(req), parse(idParam, req.params).id, parse(markLiveInput, req.body).note)
    return reply.status(result.created ? 201 : 200).send(result)
  })
}
