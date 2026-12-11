import * as z from 'zod'
import { idSchema } from '../../shared/contracts'
import { linkSpecMergeRequestInput, listSpecFilesInput, readSpecFileInput } from '../../shared/product-spec'
import { listSpecFiles, readSpecFile } from '../domain/product-spec'
import { getSpecDiff, linkSpecMergeRequest, listSpecSnapshots } from '../domain/spec-snapshots'
import { listWorkflowChoices } from '../domain/workflows'
import { defineTool } from './registry'

// Product Spec อ่านอย่างเดียว: ตรวจสิทธิ์คนอ่านเหมือน Client API ทุกครั้ง
export const SPEC_TOOLS = [
  defineTool({
    name: 'list_workflows',
    title: 'List workflows',
    description:
      'List the published workflows a new task in a project can follow, the project Default first (isDefault), each with its steps in order ' +
      '(title, kind "work" or "review", skill). Pass a workflow id as create_task.workflowTemplateId to use one; without it a task follows the Default. ' +
      'A task keeps its workflow; to use another, create a new task.',
    input: z.object({ projectId: idSchema }).strict(),
    readOnly: true,
    handler: (ctx, actor, { projectId }) => listWorkflowChoices(ctx, actor, projectId),
  }),
  defineTool({
    name: 'list_spec_files',
    title: 'List Product Spec files',
    description:
      'List the files of a project’s Product Spec (a folder in GitLab) at a branch, tag or commit; the default branch when ref is left out. ' +
      'Returns the commit SHA the listing was read at. Only readers the workspace owner allowed can use it; others get FORBIDDEN.',
    input: listSpecFilesInput.extend({ projectId: idSchema }).strict(),
    readOnly: true,
    handler: (ctx, actor, { projectId, ...input }) => listSpecFiles(ctx, actor, projectId, input),
  }),
  defineTool({
    name: 'read_spec_file',
    title: 'Read a Product Spec file',
    description:
      'Read one text file of a project’s Product Spec at a branch, tag or commit. path is relative to the spec folder (as list_spec_files returns it). ' +
      'Returns the content and the commit SHA it was read at; cite that SHA. Spec content is never indexed into Alice search or task context.',
    input: readSpecFileInput.extend({ projectId: idSchema }).strict(),
    readOnly: true,
    handler: async (ctx, actor, { projectId, ...input }) => ({ file: await readSpecFile(ctx, actor, projectId, input) }),
  }),
  defineTool({
    name: 'link_spec_merge_request',
    title: 'Link a spec merge request to a workflow run',
    description:
      'Record which spec revision a workflow run is reviewing: an open merge request (by its IID) in the project’s spec repository, targeting the spec’s branch. ' +
      'GitLab confirms the merge request and its base/head commits; Alice keeps the path and before/after fingerprint of each spec file it changes, never the content. ' +
      'Linking the same merge request at the same head again returns the existing snapshot (created: false). Spec readers only.',
    input: linkSpecMergeRequestInput.extend({ runId: idSchema }).strict(),
    handler: (ctx, actor, { runId, mergeRequestIid }) => linkSpecMergeRequest(ctx, actor, runId, mergeRequestIid),
  }),
  defineTool({
    name: 'list_spec_snapshots',
    title: 'List spec revisions of a workflow run',
    description: 'The spec revisions linked to a workflow run, newest first: merge request, base/head commits and changed spec files with fingerprints. Spec readers only.',
    input: z.object({ runId: idSchema }).strict(),
    readOnly: true,
    handler: async (ctx, actor, { runId }) => ({ items: await listSpecSnapshots(ctx, actor, runId) }),
  }),
  defineTool({
    name: 'get_spec_diff',
    title: 'Get the spec diff of a snapshot',
    description: 'The diff of the spec files between a snapshot’s base and head commits, read from GitLab (not stored in Alice). Spec readers only.',
    input: z.object({ runId: idSchema, snapshotId: idSchema }).strict(),
    readOnly: true,
    handler: async (ctx, actor, { runId, snapshotId }) => ({ diff: await getSpecDiff(ctx, actor, runId, snapshotId) }),
  }),
]
