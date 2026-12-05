import { idSchema } from '../../shared/contracts'
import { listSpecFilesInput, readSpecFileInput } from '../../shared/product-spec'
import { listSpecFiles, readSpecFile } from '../domain/product-spec'
import { defineTool } from './registry'

// Product Spec อ่านอย่างเดียว: ตรวจสิทธิ์คนอ่านเหมือน Client API ทุกครั้ง
export const SPEC_TOOLS = [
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
]
