import { describe, expect, it } from 'vitest'
import { basicWorkflowGraph, starterWorkflowGraph, workflowGraphIssues, workflowGraphSchema, type WorkflowEdge, type WorkflowGraph, type WorkflowNodeKind } from '../../src/shared/workflows'

const node = (id: string, kind: WorkflowNodeKind = 'step') => ({ id, kind, title: id, position: { x: 0, y: 0 }, assigneeId: null, skill: null, evidence: [], approverIds: [] })
const next = (from: string, to: string): WorkflowEdge => ({ from, to, kind: 'next' })
const back = (from: string, to: string): WorkflowEdge => ({ from, to, kind: 'request_changes' })

/** Start → spec → review → build → End with review sending work back to spec. */
function linear(): WorkflowGraph {
  return {
    nodes: [node('start', 'start'), node('spec'), node('review'), node('build'), node('end', 'end')],
    edges: [next('start', 'spec'), next('spec', 'review'), next('review', 'build'), next('build', 'end'), back('review', 'spec')],
  }
}

const codes = (g: WorkflowGraph) => workflowGraphIssues(g).map((i) => i.code)

describe('workflow graph rules', () => {
  it('accepts the starter graph and a main path with a request-changes edge back', () => {
    expect(workflowGraphIssues(starterWorkflowGraph())).toEqual([])
    expect(workflowGraphIssues(linear())).toEqual([])
  })

  it('needs exactly one Start and one End; Start → End alone is publishable', () => {
    expect(codes({ nodes: [], edges: [] })).toEqual(['missing_start', 'missing_end'])
    const g = linear()
    g.nodes.push(node('start2', 'start'), node('end2', 'end'))
    g.edges.push(next('start2', 'spec'))
    expect(codes(g)).toEqual(expect.arrayContaining(['multiple_starts', 'multiple_ends']))
    expect(codes({ nodes: [node('start', 'start'), node('end', 'end')], edges: [next('start', 'end')] })).toEqual([])
    expect(workflowGraphIssues(basicWorkflowGraph())).toEqual([])
  })

  it('rejects branches, dead ends and edges into Start or out of End', () => {
    const branching = linear()
    branching.edges.push(next('spec', 'build'))
    expect(workflowGraphIssues(branching)).toContainEqual(expect.objectContaining({ code: 'branching', nodeId: 'spec' }))

    const deadEnd = linear()
    deadEnd.edges = deadEnd.edges.filter((e) => !(e.from === 'build' && e.kind === 'next'))
    expect(workflowGraphIssues(deadEnd)).toContainEqual(expect.objectContaining({ code: 'dead_end', nodeId: 'build' }))

    const wrongEnds = linear()
    wrongEnds.edges.push(next('end', 'start'))
    expect(codes(wrongEnds)).toEqual(expect.arrayContaining(['into_start', 'out_of_end']))
  })

  it('reports every node the main path cannot reach', () => {
    const g = linear()
    g.nodes.push(node('orphan'))
    g.edges.push(next('orphan', 'end'))
    expect(workflowGraphIssues(g)).toEqual([expect.objectContaining({ code: 'unreachable', nodeId: 'orphan' })])
  })

  it('refuses a main path that loops instead of using request changes', () => {
    const g = linear()
    g.edges = g.edges.map((e) => (e.from === 'build' && e.kind === 'next' ? next('build', 'spec') : e))
    expect(codes(g)).toEqual(expect.arrayContaining(['cycle', 'unreachable']))
  })

  it('lets request changes only point back to an earlier step, once per step', () => {
    const forward = linear()
    forward.edges.push(back('spec', 'build'))
    expect(workflowGraphIssues(forward)).toContainEqual(expect.objectContaining({ code: 'request_changes_not_backward', edge: back('spec', 'build') }))

    const toSelf = linear()
    toSelf.edges.push(back('build', 'build'))
    expect(codes(toSelf)).toContain('request_changes_not_backward')

    const toStart = linear()
    toStart.edges.push(back('build', 'start'))
    expect(codes(toStart)).toContain('request_changes_from_start_or_end')

    const twice = linear()
    twice.edges.push(back('review', 'start'), back('build', 'spec'), back('build', 'review'))
    expect(workflowGraphIssues(twice)).toContainEqual(expect.objectContaining({ code: 'multiple_request_changes', nodeId: 'build' }))
  })

  it('rejects malformed graphs before they are saved', () => {
    const dupNode = linear()
    dupNode.nodes.push(node('spec'))
    expect(workflowGraphSchema.safeParse(dupNode).success).toBe(false)

    const dangling = linear()
    dangling.edges.push(next('build', 'nowhere'))
    expect(workflowGraphSchema.safeParse(dangling).success).toBe(false)

    const dupEdge = linear()
    dupEdge.edges.push(next('spec', 'review'))
    expect(workflowGraphSchema.safeParse(dupEdge).success).toBe(false)

    expect(workflowGraphSchema.safeParse({ ...linear(), nodes: [...linear().nodes.slice(1), { ...node('start', 'start'), title: '  ' }] }).success).toBe(false)
    expect(workflowGraphSchema.safeParse({ ...linear(), nodes: [{ ...node('bad id!', 'start') }] }).success).toBe(false)
    expect(workflowGraphSchema.safeParse(linear()).success).toBe(true)
  })
})
