import * as z from 'zod'
import type { ActorRef } from './contracts'

/*
 * Workflow templates (capability `workflow-templates`). A template keeps one editable draft graph and
 * a list of published versions. A published version is an immutable snapshot: work that already started
 * keeps the version it began with, so editing or republishing a template never changes its rules.
 *
 * The pilot graph is one main path from Start to End through steps, plus at most one "request changes"
 * edge per step that sends work back to an earlier step. There are no free conditional branches.
 */

export const WORKFLOW_NODE_KINDS = ['start', 'step', 'end'] as const
export type WorkflowNodeKind = (typeof WORKFLOW_NODE_KINDS)[number]

/** `next` moves work forward on the main path; `request_changes` returns it to an earlier step. */
export const WORKFLOW_EDGE_KINDS = ['next', 'request_changes'] as const
export type WorkflowEdgeKind = (typeof WORKFLOW_EDGE_KINDS)[number]

export const WORKFLOW_LIMITS = { nodes: 100, edges: 300, evidence: 10, approvers: 10 } as const

const actorIdSchema = z.string().trim().min(1).max(64)
const singleLine = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .refine((s) => !/[\r\n]/.test(s), 'Must be a single line')

/** Node ids are chosen by the editor and only need to be unique inside one graph. */
export const workflowNodeIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,40}$/, 'Node ids use 1–40 letters, digits, "-" or "_"')

const coordinate = z.number().finite().min(-100_000).max(100_000)

export const workflowNodeSchema = z
  .object({
    id: workflowNodeIdSchema,
    kind: z.enum(WORKFLOW_NODE_KINDS),
    title: singleLine(120).pipe(z.string().min(1, 'Every node needs a title')),
    /** Canvas position only: it never affects permissions or status. */
    position: z.object({ x: coordinate, y: coordinate }).strict(),
    /** Who does the step (a person or an agent). */
    assigneeId: actorIdSchema.nullable().default(null),
    /** Agent skill the step uses, e.g. `alice-spec`. */
    skill: singleLine(120).nullable().default(null),
    /** What must be attached before the step can finish, one line each. */
    evidence: z.array(singleLine(200).pipe(z.string().min(1))).max(WORKFLOW_LIMITS.evidence).default([]),
    /** People who approve the step before work moves on. Empty means no approval. */
    approverIds: z.array(actorIdSchema).max(WORKFLOW_LIMITS.approvers).default([]),
  })
  .strict()

export const workflowEdgeSchema = z.object({ from: workflowNodeIdSchema, to: workflowNodeIdSchema, kind: z.enum(WORKFLOW_EDGE_KINDS) }).strict()

/** A graph that is well formed (ids unique, edges point at nodes). Whether it can be published is `workflowGraphIssues`. */
export const workflowGraphSchema = z
  .object({
    nodes: z.array(workflowNodeSchema).max(WORKFLOW_LIMITS.nodes),
    edges: z.array(workflowEdgeSchema).max(WORKFLOW_LIMITS.edges),
  })
  .strict()
  .superRefine((graph, ctx) => {
    const ids = new Set<string>()
    graph.nodes.forEach((n, i) => {
      if (ids.has(n.id)) ctx.addIssue({ code: 'custom', path: ['nodes', i, 'id'], message: `Node id ${n.id} is used twice` })
      ids.add(n.id)
    })
    const seen = new Set<string>()
    graph.edges.forEach((e, i) => {
      for (const end of ['from', 'to'] as const)
        if (!ids.has(e[end])) ctx.addIssue({ code: 'custom', path: ['edges', i, end], message: `Edge points at unknown node ${e[end]}` })
      const key = `${e.kind}:${e.from}:${e.to}`
      if (seen.has(key)) ctx.addIssue({ code: 'custom', path: ['edges', i], message: 'The same edge is listed twice' })
      seen.add(key)
    })
  })

export type WorkflowNode = z.infer<typeof workflowNodeSchema>
export type WorkflowEdge = z.infer<typeof workflowEdgeSchema>
export type WorkflowGraph = z.infer<typeof workflowGraphSchema>

export const WORKFLOW_ISSUE_CODES = [
  'missing_start',
  'multiple_starts',
  'missing_end',
  'multiple_ends',
  'into_start',
  'out_of_end',
  'branching',
  'dead_end',
  'cycle',
  'unreachable',
  'request_changes_from_start_or_end',
  'request_changes_not_backward',
  'multiple_request_changes',
  'unknown_actor',
  'approver_not_person',
] as const
export type WorkflowIssueCode = (typeof WORKFLOW_ISSUE_CODES)[number]

/** One reason a graph cannot be published, pointing at the node or edge to fix. */
export interface WorkflowGraphIssue {
  code: WorkflowIssueCode
  message: string
  nodeId?: string
  edge?: WorkflowEdge
}

/**
 * Reasons a well-formed graph cannot be published; empty when it can. Pure, so the Builder can show the
 * same answer as the server before publishing. Actor checks need the server and are added there.
 */
export function workflowGraphIssues(graph: WorkflowGraph): WorkflowGraphIssue[] {
  const issues: WorkflowGraphIssue[] = []
  const byId = new Map(graph.nodes.map((n) => [n.id, n]))
  const starts = graph.nodes.filter((n) => n.kind === 'start')
  const ends = graph.nodes.filter((n) => n.kind === 'end')
  if (starts.length === 0) issues.push({ code: 'missing_start', message: 'Add a Start node' })
  for (const extra of starts.slice(1)) issues.push({ code: 'multiple_starts', message: 'Only one Start node is allowed', nodeId: extra.id })
  if (ends.length === 0) issues.push({ code: 'missing_end', message: 'Add an End node' })
  for (const extra of ends.slice(1)) issues.push({ code: 'multiple_ends', message: 'Only one End node is allowed', nodeId: extra.id })

  const next = new Map<string, string[]>()
  for (const e of graph.edges.filter((x) => x.kind === 'next')) {
    if (byId.get(e.to)?.kind === 'start') issues.push({ code: 'into_start', message: 'Nothing can lead into Start', edge: e })
    if (byId.get(e.from)?.kind === 'end') issues.push({ code: 'out_of_end', message: 'End cannot lead anywhere', edge: e })
    next.set(e.from, [...(next.get(e.from) ?? []), e.to])
  }
  for (const n of graph.nodes) {
    const out = next.get(n.id) ?? []
    if (out.length > 1) issues.push({ code: 'branching', message: `"${n.title}" leads to ${out.length} steps; a step leads to exactly one next step`, nodeId: n.id })
    if (out.length === 0 && n.kind !== 'end') issues.push({ code: 'dead_end', message: `"${n.title}" does not lead to a next step`, nodeId: n.id })
  }

  // ทางหลัก: เดินตาม next จาก Start (ถ้าแตกกิ่งแล้วจะถูกรายงานไว้ข้างบน ใช้กิ่งแรกต่อ)
  const order = new Map<string, number>()
  if (starts.length === 1) {
    let current: string | undefined = starts[0].id
    while (current !== undefined) {
      if (order.has(current)) {
        issues.push({ code: 'cycle', message: `The main path loops back to "${byId.get(current)!.title}"; use a request-changes edge to go back`, nodeId: current })
        break
      }
      order.set(current, order.size)
      current = next.get(current)?.[0]
    }
    for (const n of graph.nodes)
      if (!order.has(n.id)) issues.push({ code: 'unreachable', message: `"${n.title}" cannot be reached from Start`, nodeId: n.id })
  }

  const returns = new Map<string, number>()
  for (const e of graph.edges.filter((x) => x.kind === 'request_changes')) {
    const from = byId.get(e.from)!
    const to = byId.get(e.to)!
    returns.set(e.from, (returns.get(e.from) ?? 0) + 1)
    if (from.kind !== 'step' || to.kind !== 'step') {
      issues.push({ code: 'request_changes_from_start_or_end', message: 'Request changes connects two steps', edge: e })
      continue
    }
    const fromAt = order.get(e.from)
    const toAt = order.get(e.to)
    // ถ้าอยู่นอกทางหลักจะมี unreachable แล้ว ไม่ต้องรายงานซ้ำ
    if (fromAt !== undefined && toAt !== undefined && toAt >= fromAt)
      issues.push({ code: 'request_changes_not_backward', message: `Request changes from "${from.title}" must go back to an earlier step`, edge: e })
  }
  for (const [nodeId, count] of returns)
    if (count > 1) issues.push({ code: 'multiple_request_changes', message: `"${byId.get(nodeId)!.title}" has ${count} request-changes edges; keep one`, nodeId })
  return issues
}

/** The workflow every project starts with: Start → End, so its tasks behave like plain tasks. */
export function basicWorkflowGraph(): WorkflowGraph {
  const node = (id: string, kind: WorkflowNodeKind, title: string, x: number): WorkflowNode => ({
    id,
    kind,
    title,
    position: { x, y: 0 },
    assigneeId: null,
    skill: null,
    evidence: [],
    approverIds: [],
  })
  return { nodes: [node('start', 'start', 'Start', 0), node('end', 'end', 'End', 240)], edges: [{ from: 'start', to: 'end', kind: 'next' }] }
}

export const BASIC_WORKFLOW_NAME = 'Basic'

/** A draft every new template starts from: Start → one step → End. */
export function starterWorkflowGraph(): WorkflowGraph {
  const node = (id: string, kind: WorkflowNodeKind, title: string, x: number): WorkflowNode => ({
    id,
    kind,
    title,
    position: { x, y: 0 },
    assigneeId: null,
    skill: null,
    evidence: [],
    approverIds: [],
  })
  return {
    nodes: [node('start', 'start', 'Start', 0), node('step-1', 'step', 'Step 1', 240), node('end', 'end', 'End', 480)],
    edges: [
      { from: 'start', to: 'step-1', kind: 'next' },
      { from: 'step-1', to: 'end', kind: 'next' },
    ],
  }
}

export const workflowTemplateNameSchema = singleLine(120).pipe(z.string().min(1, 'Name is required'))
const descriptionSchema = z.string().max(4000)

export const createWorkflowTemplateInput = z.object({ name: workflowTemplateNameSchema, description: descriptionSchema.default('') }).strict()

/** Saving a draft needs the revision it was based on, so a stale editor cannot overwrite a newer draft. */
export const saveWorkflowDraftInput = z
  .object({
    baseRevision: z.number().int().min(1),
    name: workflowTemplateNameSchema.optional(),
    description: descriptionSchema.optional(),
    graph: workflowGraphSchema.optional(),
  })
  .strict()

/** Publishing names the draft revision the person reviewed; a newer draft answers CONFLICT. */
export const publishWorkflowTemplateInput = z.object({ draftRevision: z.number().int().min(1) }).strict()

export const setWorkflowPublishersInput = z.object({ actorIds: z.array(actorIdSchema).max(50) }).strict()

/** Makes a published template the project's Default: tasks created later follow it unless they choose another. */
export const setDefaultWorkflowInput = z.object({ templateId: actorIdSchema }).strict()

export interface WorkflowVersionSummary {
  id: string
  version: number
  /** The draft revision this version was published from. */
  draftRevision: number
  publishedAt: string
  publishedBy: ActorRef | null
}

export interface WorkflowVersion extends WorkflowVersionSummary {
  templateId: string
  name: string
  graph: WorkflowGraph
}

export interface WorkflowTemplateSummary {
  id: string
  projectId: string
  name: string
  description: string
  draftRevision: number
  latestVersion: WorkflowVersionSummary | null
  /** The draft differs from the latest published version (or nothing is published yet). */
  hasUnpublishedChanges: boolean
  /** New tasks in the project follow this template unless they choose another. */
  isDefault: boolean
  /** The latest published version has at least one step (false when nothing is published). */
  hasSteps: boolean
  /** Whether the signed-in person may publish this template and make it the Default. */
  canPublish: boolean
  createdAt: string
  updatedAt: string
  updatedBy: ActorRef | null
}

export interface WorkflowTemplate extends WorkflowTemplateSummary {
  graph: WorkflowGraph
  /** Why the draft cannot be published yet; empty when it can. */
  issues: WorkflowGraphIssue[]
  /** People besides the workspace owner who may publish this template. */
  publishers: ActorRef[]
  versions: WorkflowVersionSummary[]
}

// ---------- runs ----------

/*
 * A run moves one task through one published version, step by step: the task itself carries the current
 * step. The version is pinned when the task is created, so later versions never change a run that already
 * started. Each step keeps a record of its status, round and last holder.
 */

export const WORKFLOW_RUN_STATUSES = ['active', 'done', 'canceled'] as const
export type WorkflowRunStatus = (typeof WORKFLOW_RUN_STATUSES)[number]

export const WORKFLOW_STEP_STATUSES = ['locked', 'ready', 'in_progress', 'waiting_for_review', 'done'] as const
export type WorkflowStepStatus = (typeof WORKFLOW_STEP_STATUSES)[number]


export const WORKFLOW_DECISIONS = ['approved', 'changes_requested'] as const
export type WorkflowDecisionKind = (typeof WORKFLOW_DECISIONS)[number]

/** An approver's decision on a review step. With a connected spec, `snapshotId` names the revision they reviewed. */
export const decideWorkflowStepInput = z
  .object({
    decision: z.enum(['approve', 'request_changes']),
    snapshotId: z.string().trim().min(1).max(64).optional(),
    note: z.string().trim().max(2_000).optional(),
    /** Verify: the code commit the approval rests on; GitLab must know it. */
    commitSha: z.string().trim().regex(/^[0-9a-f]{7,64}$/i, 'Use a commit SHA').optional(),
    /** Bug fixes and refactors: approve the spec as it is on its branch, saying why it needs no change. */
    specUnchanged: z.object({ reason: z.string().trim().min(1).max(2_000) }).strict().optional(),
  })
  .strict()

export const markMergedInput = z.object({ mergeRequestIid: z.coerce.number().int().min(1).max(1_000_000_000) }).strict()
export const markLiveInput = z.object({ note: z.string().trim().min(1).max(2_000) }).strict()

/** Delivery after the work: Merged is confirmed by GitLab, Live by a person. */
export interface WorkflowRunDelivery {
  merged: { mergeRequestIid: number; mergeCommitSha: string | null; at: string; by: ActorRef | null } | null
  live: { note: string; at: string; by: ActorRef | null } | null
}

export interface WorkflowStepDecision {
  id: string
  nodeId: string
  round: number
  decision: WorkflowDecisionKind
  snapshotId: string | null
  headSha: string | null
  note: string | null
  /** The code commit a Verify approval rests on. */
  evidenceCommitSha: string | null
  /** Set when the spec was approved as it is, without a merge request. */
  specUnchangedReason: string | null
  decidedBy: ActorRef
  decidedAt: string
}

export interface WorkflowRunTaskRef {
  id: string
  title: string
  status: string
  assignee: ActorRef | null
}

export interface WorkflowRunStep {
  nodeId: string
  title: string
  status: WorkflowStepStatus
  /** How many times the step was opened; grows when a reviewer requests changes. */
  round: number
  /** The step's task, once the step has opened. */
  task: WorkflowRunTaskRef | null
  /** Who the pinned version says does the step. */
  assignee: ActorRef | null
  approvers: ActorRef[]
  skill: string | null
  evidence: string[]
  /** The step work moves to when this one is done (null before End). */
  nextNodeId: string | null
  /** Where request changes sends work back to, if anywhere. */
  requestChangesTo: string | null
  /** Why a locked step cannot start yet. */
  lockedReason: string | null
  /** Why an open step cannot move on yet (for example the spec needs another review); null when it can. */
  blockedReason: string | null
}

export interface WorkflowRun {
  id: string
  projectId: string
  status: WorkflowRunStatus
  template: { id: string; name: string }
  /** The published version this run follows; it never changes after the run starts. */
  version: { id: string; version: number; name: string }
  task: WorkflowRunTaskRef
  currentNodeId: string | null
  /** The pinned version's graph, for drawing the run. */
  graph: WorkflowGraph
  /** Steps in main-path order. */
  steps: WorkflowRunStep[]
  /** Approvers' decisions, oldest first; never removed. */
  decisions: WorkflowStepDecision[]
  delivery: WorkflowRunDelivery
  startedAt: string
  startedBy: ActorRef | null
  updatedAt: string
}

/** How a task takes part in a run: the work the run is for, or the task of one step. */
/** A published workflow a new task can follow (MCP `list_workflows`). */
export interface WorkflowChoice {
  id: string
  name: string
  description: string
  isDefault: boolean
  version: number
  steps: Array<{ nodeId: string; title: string; kind: 'work' | 'review'; skill: string | null }>
}

export interface TaskWorkflow {
  run: WorkflowRun
}
