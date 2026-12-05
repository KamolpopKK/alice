import type { FastifyInstance } from 'fastify'
import * as z from 'zod'
import { idSchema } from '../../shared/contracts'
import { listSpecFilesInput, readSpecFileInput, setSpecBindingInput } from '../../shared/product-spec'
import type { AppContext } from '../context'
import { getSpecBinding, listSpecFiles, readSpecFile, removeSpecBinding, setSpecBinding } from '../domain/product-spec'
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
}
