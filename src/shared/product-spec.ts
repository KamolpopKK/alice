import * as z from 'zod'
import { idSchema, type ActorRef } from './contracts'

// ตัวอักษรควบคุม (U+0000–U+001F, U+007F) ไม่อยู่ใน path หรือ ref ที่ถูกต้อง
const hasControl = (s: string) => [...s].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)

/** One relative path segment list: no empty, `.` or `..` segments, no backslashes or control characters. */
function safeRelativePath(label: string) {
  return z
    .string()
    .trim()
    .min(1)
    .max(1_000)
    .refine((p) => !p.startsWith('/') && !p.endsWith('/') && !p.includes('\\') && !hasControl(p) && p.split('/').every((s) => s !== '' && s !== '.' && s !== '..'), {
      message: `${label} must be a relative path inside the repository, without “.” or “..”`,
    })
}

export const specFolderSchema = safeRelativePath('The spec folder')
export const specFilePathSchema = safeRelativePath('The file path')
/** A branch, tag or commit SHA. */
export const specRefSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine((r) => !/[\s\\~^:?*[]/.test(r) && !hasControl(r) && !r.includes('..') && !r.startsWith('-'), { message: 'Not a valid branch, tag or commit' })

export const setSpecBindingInput = z
  .object({
    /** GitLab project path (`group/project`) or numeric id. */
    gitlabProject: z.string().trim().min(1).max(500).regex(/^[\w.-]+(\/[\w.-]+)*$/, 'Use the GitLab project path, like group/project'),
    specPath: specFolderSchema,
    defaultBranch: specRefSchema,
    /** Name of a server credential (ALICE_GITLAB_TOKEN_<NAME>), never the token. */
    credential: z.string().trim().min(1).max(64).regex(/^[a-z0-9_]+$/i, 'Use the credential name configured on the server'),
    /** People and agents, besides the owner, who may read the spec. */
    readerIds: z.array(idSchema).max(200).default([]),
  })
  .strict()

export const listSpecFilesInput = z.object({ ref: specRefSchema.optional() }).strict()
export const readSpecFileInput = z.object({ path: specFilePathSchema, ref: specRefSchema.optional() }).strict()

export interface SpecBinding {
  projectId: string
  gitlabProject: string
  specPath: string
  defaultBranch: string
  credential: string
  readers: ActorRef[]
  updatedAt: string
  updatedBy: ActorRef | null
}

export interface SpecBindingView {
  /** Null when no spec is connected, or when the viewer may not read it. */
  binding: SpecBinding | null
  /** Whether a spec is connected at all (visible to everyone in the workspace). */
  connected: boolean
  canRead: boolean
  canManage: boolean
  /** Credential names the server offers (owner only; empty for others). */
  credentials: string[]
}

export interface SpecFile {
  /** Path relative to the spec folder. */
  path: string
}

export interface SpecTree {
  ref: string
  commitSha: string
  files: SpecFile[]
}

export interface SpecFileContent {
  path: string
  ref: string
  commitSha: string
  content: string
}
