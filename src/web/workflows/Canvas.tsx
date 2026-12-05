import { useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { AlertTriangle, LayoutGrid } from 'lucide-react'
import type { WorkflowEdge, WorkflowEdgeKind, WorkflowGraph, WorkflowGraphIssue, WorkflowNode } from '../../shared/workflows'
import { Button, Icon, SegmentedControl } from '../ui'
import { connect, removeStep, tidy, updateNode } from './graph-edit'

const NODE_W = 180
const NODE_H = 72
const PAD = 48
export const KIND_LABEL: Record<WorkflowNode['kind'], string> = { start: 'Start', step: 'Step', end: 'End' }

export type Selection = { node: string } | { edge: WorkflowEdge } | null
export const sameEdge = (a: WorkflowEdge, b: WorkflowEdge) => a.from === b.from && a.to === b.to && a.kind === b.kind

function edgePath(a: WorkflowNode, b: WorkflowNode, kind: WorkflowEdgeKind, o: { x: number; y: number }) {
  const ax = a.position.x + o.x
  const ay = a.position.y + o.y
  const bx = b.position.x + o.x
  const by = b.position.y + o.y
  if (kind === 'request_changes') {
    // โค้งกลับเหนือ node: แยกจากเส้นหลักได้ด้วยรูปร่าง (และเส้นประ) ไม่ใช่สีอย่างเดียว
    const sx = ax + NODE_W / 2
    const ex = bx + NODE_W / 2
    const lift = Math.min(ay, by) - 40 - Math.abs(sx - ex) / 8
    return { d: `M ${sx} ${ay} C ${sx} ${lift}, ${ex} ${lift}, ${ex} ${by}`, mid: { x: (sx + ex) / 2, y: lift + 10 } }
  }
  const sx = ax + NODE_W
  const sy = ay + NODE_H / 2
  const ex = bx
  const ey = by + NODE_H / 2
  const bend = Math.max(40, Math.abs(ex - sx) / 2)
  return { d: `M ${sx} ${sy} C ${sx + bend} ${sy}, ${ex - bend} ${ey}, ${ex} ${ey}`, mid: { x: (sx + ex) / 2, y: (sy + ey) / 2 } }
}

/**
 * The workflow canvas. Editable in the Builder (drag nodes, drag from a handle to connect, arrow keys move a
 * focused node). With `readOnly` it only draws the graph and selects nodes, and `status` adds a line to each
 * node (Run View).
 */
export function Canvas({
  graph,
  issues = [],
  selection,
  onSelect,
  onChange,
  readOnly = false,
  status,
  label = 'Workflow canvas',
}: {
  graph: WorkflowGraph
  issues?: WorkflowGraphIssue[]
  selection: Selection
  onSelect: (s: Selection) => void
  onChange?: (g: WorkflowGraph) => void
  readOnly?: boolean
  status?: (node: WorkflowNode) => ReactNode
  label?: string
}) {
  const change = (g: WorkflowGraph) => onChange?.(g)
  const [connectKind, setConnectKind] = useState<WorkflowEdgeKind>('next')
  const [connecting, setConnecting] = useState<{ from: string; to?: { x: number; y: number } } | null>(null)
  const drag = useRef<{ id: string; dx: number; dy: number; startX: number; startY: number; moved: boolean } | null>(null)
  const plane = useRef<HTMLDivElement>(null)
  const xs = graph.nodes.map((n) => n.position.x)
  const ys = graph.nodes.map((n) => n.position.y)
  const minX = Math.min(0, ...xs)
  const minY = Math.min(0, ...ys)
  const origin = { x: PAD - minX, y: PAD + 60 - minY }
  const width = Math.max(600, Math.max(0, ...xs) - minX + NODE_W + PAD * 2)
  const height = Math.max(320, Math.max(0, ...ys) - minY + NODE_H + PAD * 2 + 60)
  const byId = new Map(graph.nodes.map((n) => [n.id, n]))
  const nodeIssues = new Set(issues.flatMap((i) => (i.nodeId ? [i.nodeId] : [])))
  const edgeIssue = (e: WorkflowEdge) => issues.some((i) => i.edge && sameEdge(i.edge, e))
  const selectedNode = selection && 'node' in selection ? selection.node : null
  const selectedEdge = selection && 'edge' in selection ? selection.edge : null

  const pointIn = (e: { clientX: number; clientY: number }) => {
    const r = plane.current!.getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }
  const finishConnect = (to: string) => {
    if (connecting && connecting.from !== to) change(connect(graph, connecting.from, to, connectKind))
    setConnecting(null)
  }

  const onNodePointerDown = (e: ReactPointerEvent, node: WorkflowNode) => {
    if (readOnly || e.button !== 0 || connecting) return
    const p = pointIn(e)
    drag.current = { id: node.id, dx: p.x - (node.position.x + origin.x), dy: p.y - (node.position.y + origin.y), startX: p.x, startY: p.y, moved: false }
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  }
  const onNodePointerMove = (e: ReactPointerEvent) => {
    const d = drag.current
    if (!d) return
    const p = pointIn(e)
    if (!d.moved && Math.hypot(p.x - d.startX, p.y - d.startY) < 4) return
    d.moved = true
    change(updateNode(graph, d.id, { position: { x: Math.round(p.x - d.dx - origin.x), y: Math.round(p.y - d.dy - origin.y) } }))
  }
  const onNodePointerUp = (node: WorkflowNode) => {
    const d = drag.current
    drag.current = null
    if (connecting) finishConnect(node.id)
    else if (!d?.moved) onSelect({ node: node.id })
  }
  const onNodeKey = (e: KeyboardEvent, node: WorkflowNode) => {
    if (readOnly) return
    const step = e.shiftKey ? 80 : 20
    const move = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key]
    if (move) {
      e.preventDefault()
      change(updateNode(graph, node.id, { position: { x: node.position.x + move[0], y: node.position.y + move[1] } }))
    } else if (e.key === 'Escape' && connecting) {
      setConnecting(null)
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && node.kind === 'step') {
      e.preventDefault()
      change(removeStep(graph, node.id))
      onSelect(null)
    }
  }

  return (
    <section className="wf-canvas-wrap" aria-label={label}>
      {!readOnly && (
      <div className="wf-toolbar">
        <SegmentedControl
          label="New connections"
          value={connectKind}
          onValueChange={(v) => setConnectKind(v as WorkflowEdgeKind)}
          options={[
            { value: 'next', label: 'Next step' },
            { value: 'request_changes', label: 'Request changes' },
          ]}
        />
        <Button size="sm" icon={LayoutGrid} onClick={() => change(tidy(graph))}>
          Tidy layout
        </Button>
        {connecting ? (
          <p className="resource-meta" role="status">
            Connecting from “{byId.get(connecting.from)?.title}”: choose the {connectKind === 'next' ? 'next step' : 'step to send work back to'}, or press Escape.
          </p>
        ) : (
          <p className="resource-meta">Drag nodes to arrange them. Drag from a node’s handle to another node to connect them.</p>
        )}
      </div>
      )}
      <div
        className="wf-canvas"
        onPointerMove={(e) => connecting && setConnecting({ ...connecting, to: pointIn(e) })}
        onPointerUp={(e) => {
          if (!connecting?.to) return
          const target = (document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null)?.closest<HTMLElement>('[data-node-id]')
          if (target) finishConnect(target.dataset.nodeId!)
          else setConnecting(null)
        }}
        onKeyDown={(e) => e.key === 'Escape' && setConnecting(null)}
      >
        <div ref={plane} className="wf-plane" style={{ width, height }}>
          <svg className="wf-edges" width={width} height={height} aria-hidden="true">
            <defs>
              <marker id="wf-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M 0 0 L 10 5 L 0 10 z" className="wf-arrow" />
              </marker>
            </defs>
            {graph.edges.map((e) => {
              const a = byId.get(e.from)
              const b = byId.get(e.to)
              if (!a || !b) return null
              const { d, mid } = edgePath(a, b, e.kind, origin)
              const bad = edgeIssue(e)
              const selected = selectedEdge !== null && sameEdge(selectedEdge, e)
              return (
                <g key={`${e.kind}:${e.from}:${e.to}`} className={`wf-edge wf-edge--${e.kind}${bad ? ' has-issue' : ''}${selected ? ' is-selected' : ''}`}>
                  <path d={d} className="wf-edge-hit" onClick={() => onSelect({ edge: e })} />
                  <path d={d} className="wf-edge-line" markerEnd="url(#wf-arrow)" />
                  {bad && (
                    <text x={mid.x} y={mid.y} className="wf-edge-flag" textAnchor="middle">
                      Fix
                    </text>
                  )}
                </g>
              )
            })}
            {connecting?.to &&
              (() => {
                const from = byId.get(connecting.from)!
                return <line x1={from.position.x + origin.x + NODE_W} y1={from.position.y + origin.y + NODE_H / 2} x2={connecting.to.x} y2={connecting.to.y} className="wf-edge-draft" />
              })()}
          </svg>
          {graph.nodes.map((n) => (
            <div
              key={n.id}
              data-node-id={n.id}
              className={`wf-node wf-node--${n.kind}${readOnly ? ' is-readonly' : ''}${selectedNode === n.id ? ' is-selected' : ''}${nodeIssues.has(n.id) ? ' has-issue' : ''}${connecting ? ' is-target' : ''}`}
              style={{ left: n.position.x + origin.x, top: n.position.y + origin.y, width: NODE_W, height: NODE_H }}
              onPointerDown={(e) => onNodePointerDown(e, n)}
              onPointerMove={onNodePointerMove}
              onPointerUp={(e) => {
                if (connecting) e.stopPropagation()
                onNodePointerUp(n)
              }}
            >
              <button
                type="button"
                className="wf-node-body"
                aria-pressed={selectedNode === n.id}
                aria-label={`${KIND_LABEL[n.kind]}: ${n.title}${nodeIssues.has(n.id) ? ' (needs a fix)' : ''}`}
                onKeyDown={(e) => onNodeKey(e, n)}
                onClick={(e) => {
                  // คลิกด้วยเมาส์จัดการใน pointerup แล้ว; Enter/Space จากคีย์บอร์ดมาที่นี่ (detail = 0)
                  if (e.detail !== 0) return
                  if (connecting) finishConnect(n.id)
                  else onSelect({ node: n.id })
                }}
              >
                <span className="wf-node-kind">{KIND_LABEL[n.kind]}</span>
                <span className="wf-node-title">{n.title}</span>
                {status?.(n)}
                {nodeIssues.has(n.id) && (
                  <span className="wf-node-flag">
                    <Icon icon={AlertTriangle} size="sm" /> Fix
                  </span>
                )}
              </button>
              {!readOnly && n.kind !== 'end' && (
                <button
                  type="button"
                  className="wf-handle"
                  aria-label={`Connect from ${n.title}`}
                  onPointerDown={(e) => {
                    e.stopPropagation()
                    if (e.button !== 0) return
                    ;(e.currentTarget as HTMLElement).releasePointerCapture?.(e.pointerId)
                    setConnecting({ from: n.id, to: pointIn(e) })
                  }}
                  onClick={(e) => {
                    if (e.detail === 0) setConnecting({ from: n.id })
                  }}
                />
              )}
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}
