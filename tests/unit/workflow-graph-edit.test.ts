import { describe, expect, it } from 'vitest'
import { starterWorkflowGraph, workflowGraphIssues } from '../../src/shared/workflows'
import { connect, insertStepAfter, insertStepBefore, moveStep, orderedNodes, removeStep, tidy } from '../../src/web/workflows/graph-edit'

const titles = (g: ReturnType<typeof starterWorkflowGraph>) => orderedNodes(g).map((n) => n.title)

describe('Workflow Builder edits', () => {
  it('inserts, reorders and removes steps while keeping one valid main path', () => {
    let g = starterWorkflowGraph()
    g = insertStepBefore(g, 'end', 'Review').graph
    const spec = insertStepAfter(g, 'start', 'Spec')
    g = spec.graph
    expect(titles(g)).toEqual(['Start', 'Spec', 'Step 1', 'Review', 'End'])
    expect(workflowGraphIssues(g)).toEqual([])

    g = moveStep(g, spec.id, 1)
    expect(titles(g)).toEqual(['Start', 'Step 1', 'Spec', 'Review', 'End'])
    expect(workflowGraphIssues(g)).toEqual([])
    // ขั้นแรกเลื่อนขึ้นอีกไม่ได้ และ Start/End ไม่ขยับ
    expect(moveStep(g, 'step-1', -1)).toBe(g)
    expect(moveStep(g, 'start', 1)).toBe(g)

    g = removeStep(g, spec.id)
    expect(titles(g)).toEqual(['Start', 'Step 1', 'Review', 'End'])
    expect(workflowGraphIssues(g)).toEqual([])
    expect(removeStep(g, 'end')).toBe(g)
  })

  it('keeps one edge of each kind per node and flags request changes that a reorder turns forward', () => {
    let g = insertStepBefore(starterWorkflowGraph(), 'end', 'Review').graph
    const review = orderedNodes(g)[2].id
    g = connect(g, review, 'step-1', 'request_changes')
    expect(workflowGraphIssues(g)).toEqual([])
    g = connect(g, review, 'start', 'request_changes')
    expect(g.edges.filter((e) => e.kind === 'request_changes')).toEqual([{ from: review, to: 'start', kind: 'request_changes' }])
    g = connect(g, review, 'step-1', 'request_changes')

    g = moveStep(g, review, -1)
    expect(workflowGraphIssues(g).map((i) => i.code)).toEqual(['request_changes_not_backward'])
    expect(connect(g, review, review, 'next')).toBe(g)
  })

  it('tidies the main path left to right and parks unreachable nodes below', () => {
    const g = insertStepBefore(starterWorkflowGraph(), 'end', 'Review').graph
    const loose = { ...g, nodes: [...g.nodes, { ...g.nodes[1], id: 'loose', title: 'Loose', position: { x: 999, y: 999 } }] }
    const laid = tidy(loose)
    expect(orderedNodes(laid).map((n) => [n.title, n.position.x, n.position.y])).toEqual([
      ['Start', 0, 0],
      ['Step 1', 240, 0],
      ['Review', 480, 0],
      ['End', 720, 0],
      ['Loose', 0, 200],
    ])
  })
})
