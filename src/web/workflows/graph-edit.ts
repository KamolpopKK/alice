import type { WorkflowEdge, WorkflowEdgeKind, WorkflowGraph, WorkflowNode } from '../../shared/workflows'

/*
 * Pure edits the Workflow Builder applies to a draft graph. Canvas gestures and the keyboard list both
 * call these, so dragging and the keyboard produce the same graph. They never refuse an edit: anything
 * that breaks the publishing rules shows up in `workflowGraphIssues` and is pointed out before publishing.
 */

export const NODE_GAP = 240

const nextOf = (g: WorkflowGraph, id: string) => g.edges.find((e) => e.kind === 'next' && e.from === id)?.to
const prevOf = (g: WorkflowGraph, id: string) => g.edges.find((e) => e.kind === 'next' && e.to === id)?.from

/** Nodes in main-path order from Start (stops at a loop), then every node the path does not reach. */
export function orderedNodes(g: WorkflowGraph): WorkflowNode[] {
  const byId = new Map(g.nodes.map((n) => [n.id, n]))
  const seen = new Set<string>()
  const out: WorkflowNode[] = []
  let current = g.nodes.find((n) => n.kind === 'start')?.id
  while (current && !seen.has(current) && byId.has(current)) {
    seen.add(current)
    out.push(byId.get(current)!)
    current = nextOf(g, current)
  }
  return [...out, ...g.nodes.filter((n) => !seen.has(n.id))]
}

export function newNodeId(g: WorkflowGraph): string {
  const used = new Set(g.nodes.map((n) => n.id))
  let i = g.nodes.length
  while (used.has(`step-${i}`)) i++
  return `step-${i}`
}

function blankStep(g: WorkflowGraph, title: string, position: { x: number; y: number }): WorkflowNode {
  return { id: newNodeId(g), kind: 'step', title, position, assigneeId: null, skill: null, evidence: [], approverIds: [] }
}

/** Shifts every node to the right of `x` by one gap, so an inserted node has room. */
function makeRoom(g: WorkflowGraph, x: number): WorkflowNode[] {
  return g.nodes.map((n) => (n.position.x > x ? { ...n, position: { ...n.position, x: n.position.x + NODE_GAP } } : n))
}

/** Inserts a new step right after `afterId` on the main path; returns the graph and the new node id. */
export function insertStepAfter(g: WorkflowGraph, afterId: string, title = 'New step'): { graph: WorkflowGraph; id: string } {
  const after = g.nodes.find((n) => n.id === afterId)
  if (!after || after.kind === 'end') return insertStepBefore(g, afterId, title)
  const node = blankStep(g, title, { x: after.position.x + NODE_GAP, y: after.position.y })
  const following = nextOf(g, afterId)
  const edges = g.edges.filter((e) => !(e.kind === 'next' && e.from === afterId))
  edges.push({ from: afterId, to: node.id, kind: 'next' })
  if (following) edges.push({ from: node.id, to: following, kind: 'next' })
  return { graph: { nodes: [...makeRoom(g, after.position.x), node], edges }, id: node.id }
}

/** Inserts a new step right before `beforeId` (used for "Add step" before End). */
export function insertStepBefore(g: WorkflowGraph, beforeId: string, title = 'New step'): { graph: WorkflowGraph; id: string } {
  const previous = prevOf(g, beforeId)
  if (previous) return insertStepAfter(g, previous, title)
  const before = g.nodes.find((n) => n.id === beforeId)
  const node = blankStep(g, title, { x: (before?.position.x ?? 0) - NODE_GAP, y: before?.position.y ?? 0 })
  return { graph: { nodes: [...g.nodes, node], edges: [...g.edges, { from: node.id, to: beforeId, kind: 'next' }] }, id: node.id }
}

/** Removes a step and joins its neighbours on the main path. Start and End stay. */
export function removeStep(g: WorkflowGraph, id: string): WorkflowGraph {
  const node = g.nodes.find((n) => n.id === id)
  if (!node || node.kind !== 'step') return g
  const previous = prevOf(g, id)
  const following = nextOf(g, id)
  const edges = g.edges.filter((e) => e.from !== id && e.to !== id)
  if (previous && following && !edges.some((e) => e.kind === 'next' && e.from === previous)) edges.push({ from: previous, to: following, kind: 'next' })
  return { nodes: g.nodes.filter((n) => n.id !== id), edges }
}

/**
 * Swaps a step with its neighbour on the main path (`-1` earlier, `1` later). Only steps move; Start and
 * End stay at the ends. Request-changes edges keep their ends, so one that now points forward is flagged.
 */
export function moveStep(g: WorkflowGraph, id: string, direction: -1 | 1): WorkflowGraph {
  const path = orderedNodes(g)
  const i = path.findIndex((n) => n.id === id)
  const j = i + direction
  if (i < 0 || path[i].kind !== 'step' || !path[j] || path[j].kind !== 'step') return g
  const [a, b] = direction === 1 ? [path[i], path[j]] : [path[j], path[i]]
  // a → b becomes b → a
  const before = prevOf(g, a.id)
  const after = nextOf(g, b.id)
  const edges = g.edges.filter((e) => !(e.kind === 'next' && (e.from === a.id || e.from === b.id || (before !== undefined && e.from === before && e.to === a.id))))
  if (before) edges.push({ from: before, to: b.id, kind: 'next' })
  edges.push({ from: b.id, to: a.id, kind: 'next' })
  if (after) edges.push({ from: a.id, to: after, kind: 'next' })
  // สลับตำแหน่งบน canvas ด้วย ให้ภาพตรงกับลำดับ
  const nodes = g.nodes.map((n) => (n.id === a.id ? { ...n, position: b.position } : n.id === b.id ? { ...n, position: a.position } : n))
  return { nodes, edges }
}

/**
 * Connects `from` to `to`. A node has one next step and one request-changes target, so a new edge of a
 * kind replaces the node's previous edge of that kind. Connecting a node to itself does nothing.
 */
export function connect(g: WorkflowGraph, from: string, to: string, kind: WorkflowEdgeKind): WorkflowGraph {
  if (from === to) return g
  const edges = g.edges.filter((e) => !(e.kind === kind && e.from === from))
  edges.push({ from, to, kind })
  return { ...g, edges }
}

/** Removes the node's edge of a kind (e.g. "no request changes"). */
export function disconnect(g: WorkflowGraph, from: string, kind: WorkflowEdgeKind): WorkflowGraph {
  return { ...g, edges: g.edges.filter((e) => !(e.kind === kind && e.from === from)) }
}

export function removeEdge(g: WorkflowGraph, edge: WorkflowEdge): WorkflowGraph {
  return { ...g, edges: g.edges.filter((e) => !(e.kind === edge.kind && e.from === edge.from && e.to === edge.to)) }
}

export function updateNode(g: WorkflowGraph, id: string, patch: Partial<Omit<WorkflowNode, 'id' | 'kind'>>): WorkflowGraph {
  return { ...g, nodes: g.nodes.map((n) => (n.id === id ? { ...n, ...patch } : n)) }
}

/** Lays the main path out left to right, and anything off the path on a row below. */
export function tidy(g: WorkflowGraph): WorkflowGraph {
  const path = orderedNodes(g)
  const onPath = new Set<string>()
  let current = g.nodes.find((n) => n.kind === 'start')?.id
  while (current && !onPath.has(current)) {
    onPath.add(current)
    current = nextOf(g, current)
  }
  let offPath = 0
  const positions = new Map<string, { x: number; y: number }>()
  path.forEach((n, i) => positions.set(n.id, onPath.has(n.id) ? { x: i * NODE_GAP, y: 0 } : { x: offPath++ * NODE_GAP, y: 200 }))
  return { ...g, nodes: g.nodes.map((n) => ({ ...n, position: positions.get(n.id)! })) }
}

export const sameGraph = (a: WorkflowGraph, b: WorkflowGraph) => JSON.stringify(a) === JSON.stringify(b)
