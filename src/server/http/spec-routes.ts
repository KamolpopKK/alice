import type { FastifyInstance } from 'fastify'
import * as z from 'zod'
import { idSchema } from '../../shared/contracts'
import { linkSpecMergeRequestInput, listSpecFilesInput, readSpecFileInput, setSpecBindingInput, specBranchInput } from '../../shared/product-spec'
import type { AppContext } from '../context'
import { getSpecBinding, listSpecFiles, readSpecFile, removeSpecBinding, setSpecBinding, specBranchStatus } from '../domain/product-spec'
import { checkSpecSnapshot, getSpecDiff, linkSpecMergeRequest, listSpecSnapshots } from '../domain/spec-snapshots'
import { requireAuth } from './auth'
import { parse } from './validate'

const idParam = z.object({ id: idSchema })

/** Product Spec (capability `product-spec`): read-only spec files from GitLab. Client API only. */
export function registerSpecRoutes(app: FastifyInstance, ctx: AppContext): void {
  app.get('/projects/:id/spec-binding', async (req) => getSpecBinding(ctx, requireAuth(req), parse(idParam, req.params).id))
  app.put('/projects/:id/spec-binding', async (req) => setSpecBinding(ctx, requireAuth(req), parse(idParam, req.params).id, parse(setSpecBindingInput, req.body)))
  app.delete('/projects/:id/spec-binding', async (req) => removeSpecBinding(ctx, requireAuth(req), parse(idParam, req.params).id))
  app.get('/projects/:id/spec/files', async (req) => listSpecFiles(ctx, requireAuth(req), parse(idParam, req.params).id, parse(listSpecFilesInput, req.query)))
  app.get('/projects/:id/spec/file', async (req) => ({ file: await readSpecFile(ctx, requireAuth(req), parse(idParam, req.params).id, parse(readSpecFileInput, req.query)) }))
  // capability `checkout-status`: Desktop asks about a branch name only
  app.get('/projects/:id/spec/branch', async (req) => ({ branch: await specBranchStatus(ctx, requireAuth(req), parse(idParam, req.params).id, parse(specBranchInput, req.query)) }))

  // ---- Draft MR ↔ spec revision (capability `spec-merge-requests`) ----
  const snapshotParams = z.object({ id: idSchema, snapshotId: idSchema })
  app.get('/workflow-runs/:id/spec-snapshots', async (req) => ({ items: await listSpecSnapshots(ctx, requireAuth(req), parse(idParam, req.params).id) }))
  app.post('/workflow-runs/:id/spec-snapshots', async (req, reply) => {
    const result = await linkSpecMergeRequest(ctx, requireAuth(req), parse(idParam, req.params).id, parse(linkSpecMergeRequestInput, req.body).mergeRequestIid)
    return reply.status(result.created ? 201 : 200).send(result)
  })
  app.get('/workflow-runs/:id/spec-snapshots/:snapshotId/diff', async (req) => {
    const { id, snapshotId } = parse(snapshotParams, req.params)
    return { diff: await getSpecDiff(ctx, requireAuth(req), id, snapshotId) }
  })
  app.get('/workflow-runs/:id/spec-snapshots/:snapshotId/check', async (req) => {
    const { id, snapshotId } = parse(snapshotParams, req.params)
    return { check: await checkSpecSnapshot(ctx, requireAuth(req), id, snapshotId) }
  })
}
