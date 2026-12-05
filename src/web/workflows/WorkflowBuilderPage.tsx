import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { Link, useParams } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, ArrowDown, ArrowLeft, ArrowUp, CircleCheck, LayoutGrid, Plus, Send, Trash2, Workflow as WorkflowIcon } from 'lucide-react'
import type { PublicActor } from '../../shared/contracts'
import { workflowGraphIssues, type WorkflowEdge, type WorkflowEdgeKind, type WorkflowGraph, type WorkflowGraphIssue, type WorkflowNode, type WorkflowTemplate } from '../../shared/workflows'
import { client } from '../api'
import { useLeaveGuard } from '../documents/leave'
import { errorText } from '../tasks/TaskDetail'
import { Badge, Banner, Button, Checkbox, ConfirmDialog, EmptyState, FieldMessage, Icon, IconButton, SegmentedControl, SelectField, Skeleton, TextArea, TextField } from '../ui'
import { connect, disconnect, insertStepAfter, insertStepBefore, moveStep, orderedNodes, removeEdge, removeStep, sameGraph, tidy, updateNode } from './graph-edit'
import './workflows.css'

const NODE_W = 180
const NODE_H = 72
const PAD = 48
const KIND_LABEL: Record<WorkflowNode['kind'], string> = { start: 'Start', step: 'Step', end: 'End' }

type Selection = { node: string } | { edge: WorkflowEdge } | null
interface Draft {
  name: string
  description: string
  graph: WorkflowGraph
}

const sameEdge = (a: WorkflowEdge, b: WorkflowEdge) => a.from === b.from && a.to === b.to && a.kind === b.kind
const draftOf = (t: WorkflowTemplate): Draft => ({ name: t.name, description: t.description, graph: t.graph })

/** Workflow Builder: a canvas to drag nodes and connect them, a settings panel, and a keyboard list of steps. */
export function WorkflowBuilderPage() {
  const { id: projectId = '', templateId = '' } = useParams()
  const qc = useQueryClient()
  const template = useQuery({ queryKey: ['workflow_template', templateId], queryFn: () => client.workflowTemplates.get(templateId) })
  const actors = useQuery({ queryKey: ['actors'], queryFn: () => client.actors.list() })
  const [base, setBase] = useState<WorkflowTemplate | null>(null)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [selection, setSelection] = useState<Selection>(null)
  const [confirmPublish, setConfirmPublish] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)

  const dirty = Boolean(base && draft && (draft.name !== base.name || draft.description !== base.description || !sameGraph(draft.graph, base.graph)))
  useLeaveGuard(dirty, () => base && setDraft(draftOf(base)))
  const remote = template.data
  // ข้อมูลจาก server ใหม่กว่า: รับเข้ามาเมื่อยังไม่มีการแก้ค้าง ไม่เขียนทับงานที่ยังไม่บันทึก
  const newerRemote = Boolean(remote && base && remote.draftRevision > base.draftRevision)
  useEffect(() => {
    if (!remote) return
    if (!base || !draft) {
      setBase(remote)
      setDraft(draftOf(remote))
    } else if (remote.draftRevision === base.draftRevision) setBase(remote) // เช่น เพิ่งเผยแพร่: draft เดิม
    else if (!dirty) {
      setBase(remote)
      setDraft(draftOf(remote))
    }
  }, [remote]) // eslint-disable-line react-hooks/exhaustive-deps

  const save = useMutation({
    mutationFn: () => client.workflowTemplates.saveDraft(templateId, { baseRevision: base!.draftRevision, name: draft!.name, description: draft!.description, graph: draft!.graph }),
    onSuccess: (saved) => {
      setBase(saved)
      setDraft(draftOf(saved))
      qc.setQueryData(['workflow_template', templateId], saved)
      void qc.invalidateQueries({ queryKey: ['workflow-templates'] })
      setNotice(`Draft saved (revision ${saved.draftRevision})`)
    },
  })
  const publish = useMutation({
    mutationFn: () => client.workflowTemplates.publish(templateId, base!.draftRevision),
    onSuccess: ({ version }) => {
      setConfirmPublish(false)
      void qc.invalidateQueries({ queryKey: ['workflow_template', templateId] })
      void qc.invalidateQueries({ queryKey: ['workflow-templates'] })
      setNotice(`Published version ${version.version}`)
    },
  })

  const people = useMemo(() => (actors.data ?? []).filter((a) => !a.deactivatedAt), [actors.data])
  if (template.isLoading || (!draft && !template.error))
    return (
      <div className="page resource-page">
        <Skeleton lines={8} />
      </div>
    )
  if (template.error || !base || !draft)
    return (
      <div className="page resource-page">
        <Banner tone="danger" title="This workflow template could not be opened">
          {template.error ? errorText(template.error) : 'Workflow template not found'}
        </Banner>
      </div>
    )

  // ปัญหาของ draft ที่ยังไม่บันทึกคำนวณฝั่ง client ด้วยกติกาเดียวกับ server; ปัญหาเรื่องคนมาจาก server
  const localIssues = workflowGraphIssues(draft.graph)
  const actorIssues = dirty ? [] : base.issues.filter((i) => i.code === 'unknown_actor' || i.code === 'approver_not_person')
  const issues = [...localIssues, ...actorIssues]
  const setGraph = (graph: WorkflowGraph) => setDraft((d) => (d ? { ...d, graph } : d))
  const publishBlocked = dirty ? 'Save the draft before publishing.' : issues.length > 0 ? 'Fix the problems listed above before publishing.' : !base.hasUnpublishedChanges ? 'This draft is already published.' : null

  return (
    <div className="page resource-page wf-page">
      <div className="resource-head">
        <div className="resource-title">
          <span className="resource-icon">
            <Icon icon={WorkflowIcon} />
          </span>
          <div>
            <p className="resource-meta">
              <Link to={`/projects/${projectId}?tab=workflows`}>
                <Icon icon={ArrowLeft} size="sm" /> Workflows
              </Link>
            </p>
            <h1>{draft.name || 'Untitled workflow'}</h1>
            <div className="resource-meta-row">
              {base.latestVersion ? <Badge tone="success">Published version {base.latestVersion.version}</Badge> : <Badge>Not published</Badge>}
              {dirty ? <Badge tone="warning">Unsaved changes</Badge> : base.hasUnpublishedChanges && base.latestVersion ? <Badge tone="info">Draft differs from version {base.latestVersion.version}</Badge> : null}
              <span className="resource-meta">Draft revision {base.draftRevision}</span>
            </div>
          </div>
        </div>
        <div className="resource-actions">
          <Button variant={dirty ? 'primary' : 'secondary'} loading={save.isPending} disabled={!dirty} onClick={() => save.mutate()}>
            Save draft
          </Button>
          {base.canPublish && (
            <Button icon={Send} disabled={publishBlocked !== null} title={publishBlocked ?? undefined} onClick={() => setConfirmPublish(true)}>
              Publish
            </Button>
          )}
        </div>
      </div>
      {save.error && <FieldMessage tone="error">{errorText(save.error)}{(save.error as { code?: string }).code === 'CONFLICT' ? ' Reload to see the newer draft; your changes stay here until then.' : ''}</FieldMessage>}
      {newerRemote && dirty && (
        <Banner tone="warning" title="Someone saved a newer draft" action={<Button size="sm" onClick={() => (setBase(remote!), setDraft(draftOf(remote!)), save.reset())}>Reload and discard my changes</Button>}>
          Revision {remote!.draftRevision} was saved while you were editing. Saving now would be refused.
        </Banner>
      )}
      {notice && (
        <p className="wf-notice" role="status">
          <Icon icon={CircleCheck} size="sm" /> {notice}
        </p>
      )}
      <IssueList issues={issues} graph={draft.graph} onPick={(i) => setSelection(i.nodeId ? { node: i.nodeId } : i.edge ? { edge: i.edge } : null)} />
      {base.canPublish && publishBlocked && issues.length === 0 && <p className="resource-meta">{publishBlocked}</p>}

      <div className="wf-layout">
        <Canvas graph={draft.graph} issues={issues} selection={selection} onSelect={setSelection} onChange={setGraph} />
        <aside className="resource-panel wf-panel" aria-label="Settings">
          <Settings draft={draft} setDraft={setDraft} selection={selection} onSelect={setSelection} people={people} issues={issues} />
        </aside>
      </div>
      <StepList graph={draft.graph} selection={selection} onSelect={setSelection} onChange={setGraph} />

      <ConfirmDialog
        open={confirmPublish}
        onOpenChange={setConfirmPublish}
        title={`Publish version ${(base.latestVersion?.version ?? 0) + 1}?`}
        confirmLabel="Publish"
        busy={publish.isPending}
        error={publish.error ? errorText(publish.error) : undefined}
        onConfirm={() => publish.mutate()}
      >
        <p>Work that starts after this uses the new version. Work already running keeps the version it started with.</p>
      </ConfirmDialog>
    </div>
  )
}

function IssueList({ issues, graph, onPick }: { issues: WorkflowGraphIssue[]; graph: WorkflowGraph; onPick: (i: WorkflowGraphIssue) => void }) {
  if (issues.length === 0)
    return (
      <p className="wf-notice">
        <Icon icon={CircleCheck} size="sm" /> Ready to publish: one path from Start to End, and every step is reachable.
      </p>
    )
  const title = (id: string) => graph.nodes.find((n) => n.id === id)?.title ?? id
  return (
    <Banner tone="warning" title={`${issues.length} ${issues.length === 1 ? 'problem' : 'problems'} to fix before publishing`}>
      <ul className="wf-issues">
        {issues.map((issue, i) => (
          <li key={i}>
            {issue.message}
            {(issue.nodeId || issue.edge) && (
              <>
                {' '}
                <Button size="sm" variant="ghost" onClick={() => onPick(issue)}>
                  {issue.nodeId ? `Show “${title(issue.nodeId)}”` : `Show the edge from “${title(issue.edge!.from)}”`}
                </Button>
              </>
            )}
          </li>
        ))}
      </ul>
    </Banner>
  )
}

// ---------- canvas ----------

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

function Canvas({
  graph,
  issues,
  selection,
  onSelect,
  onChange,
}: {
  graph: WorkflowGraph
  issues: WorkflowGraphIssue[]
  selection: Selection
  onSelect: (s: Selection) => void
  onChange: (g: WorkflowGraph) => void
}) {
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
    if (connecting && connecting.from !== to) onChange(connect(graph, connecting.from, to, connectKind))
    setConnecting(null)
  }

  const onNodePointerDown = (e: ReactPointerEvent, node: WorkflowNode) => {
    if (e.button !== 0 || connecting) return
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
    onChange(updateNode(graph, d.id, { position: { x: Math.round(p.x - d.dx - origin.x), y: Math.round(p.y - d.dy - origin.y) } }))
  }
  const onNodePointerUp = (node: WorkflowNode) => {
    const d = drag.current
    drag.current = null
    if (connecting) finishConnect(node.id)
    else if (!d?.moved) onSelect({ node: node.id })
  }
  const onNodeKey = (e: KeyboardEvent, node: WorkflowNode) => {
    const step = e.shiftKey ? 80 : 20
    const move = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key]
    if (move) {
      e.preventDefault()
      onChange(updateNode(graph, node.id, { position: { x: node.position.x + move[0], y: node.position.y + move[1] } }))
    } else if (e.key === 'Escape' && connecting) {
      setConnecting(null)
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && node.kind === 'step') {
      e.preventDefault()
      onChange(removeStep(graph, node.id))
      onSelect(null)
    }
  }

  return (
    <section className="wf-canvas-wrap" aria-label="Workflow canvas">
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
        <Button size="sm" icon={LayoutGrid} onClick={() => onChange(tidy(graph))}>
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
              className={`wf-node wf-node--${n.kind}${selectedNode === n.id ? ' is-selected' : ''}${nodeIssues.has(n.id) ? ' has-issue' : ''}${connecting ? ' is-target' : ''}`}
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
                {nodeIssues.has(n.id) && (
                  <span className="wf-node-flag">
                    <Icon icon={AlertTriangle} size="sm" /> Fix
                  </span>
                )}
              </button>
              {n.kind !== 'end' && (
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

// ---------- settings panel ----------

function Settings({
  draft,
  setDraft,
  selection,
  onSelect,
  people,
  issues,
}: {
  draft: Draft
  setDraft: (fn: (d: Draft | null) => Draft | null) => void
  selection: Selection
  onSelect: (s: Selection) => void
  people: PublicActor[]
  issues: WorkflowGraphIssue[]
}) {
  const graph = draft.graph
  const setGraph = (g: WorkflowGraph) => setDraft((d) => (d ? { ...d, graph: g } : d))
  const title = (id: string) => graph.nodes.find((n) => n.id === id)?.title ?? id

  if (selection && 'edge' in selection) {
    const e = selection.edge
    const exists = graph.edges.some((x) => sameEdge(x, e))
    if (!exists) return <EmptyState title="Nothing selected">Choose a node or a connection on the canvas.</EmptyState>
    const problems = issues.filter((i) => i.edge && sameEdge(i.edge, e))
    return (
      <div className="wf-settings">
        <h2 className="resource-panel-title">{e.kind === 'next' ? 'Next step' : 'Request changes'}</h2>
        <p>
          From “{title(e.from)}” {e.kind === 'next' ? 'to' : 'back to'} “{title(e.to)}”.
        </p>
        {problems.map((p, i) => (
          <FieldMessage key={i} tone="error">
            {p.message}
          </FieldMessage>
        ))}
        <Button
          variant="danger"
          icon={Trash2}
          onClick={() => {
            setGraph(removeEdge(graph, e))
            onSelect(null)
          }}
        >
          Remove connection
        </Button>
      </div>
    )
  }

  const node = selection && 'node' in selection ? graph.nodes.find((n) => n.id === selection.node) : undefined
  if (!node)
    return (
      <div className="wf-settings">
        <h2 className="resource-panel-title">Template</h2>
        <TextField label="Name" value={draft.name} maxLength={120} required onChange={(e) => setDraft((d) => (d ? { ...d, name: e.target.value } : d))} />
        <TextArea label="Description" value={draft.description} rows={3} maxLength={4000} onChange={(e) => setDraft((d) => (d ? { ...d, description: e.target.value } : d))} />
        <p className="resource-meta">Choose a node or a connection to change it.</p>
      </div>
    )

  const set = (patch: Partial<Omit<WorkflowNode, 'id' | 'kind'>>) => setGraph(updateNode(graph, node.id, patch))
  const next = graph.edges.find((e) => e.kind === 'next' && e.from === node.id)?.to ?? ''
  const back = graph.edges.find((e) => e.kind === 'request_changes' && e.from === node.id)?.to ?? ''
  const path = orderedNodes(graph)
  const earlierSteps = path.slice(0, path.findIndex((n) => n.id === node.id)).filter((n) => n.kind === 'step')
  const humans = people.filter((p) => p.kind === 'human')
  const problems = issues.filter((i) => i.nodeId === node.id)
  return (
    <div className="wf-settings">
      <h2 className="resource-panel-title">
        {KIND_LABEL[node.kind]}: {node.title}
      </h2>
      {problems.map((p, i) => (
        <FieldMessage key={i} tone="error">
          {p.message}
        </FieldMessage>
      ))}
      <TextField label="Title" value={node.title} maxLength={120} required onChange={(e) => set({ title: e.target.value })} />
      {node.kind === 'step' && (
        <>
          <SelectField
            label="Who does it"
            value={node.assigneeId ?? ''}
            onChange={(e) => set({ assigneeId: e.target.value || null })}
            options={[{ value: '', label: 'Not set' }, ...people.map((p) => ({ value: p.id, label: `${p.displayName}${p.kind === 'agent' ? ' (agent)' : ''}` }))]}
          />
          <TextField label="Skill" hint="The agent skill this step uses, for example alice-spec." value={node.skill ?? ''} maxLength={120} onChange={(e) => set({ skill: e.target.value.trim() ? e.target.value : null })} />
          <EvidenceField key={node.id} evidence={node.evidence} onChange={(evidence) => set({ evidence })} />
          <fieldset className="wf-fieldset">
            <legend className="ui-field-label">Approved by</legend>
            {humans.length === 0 && <p className="resource-meta">No people in this workspace yet.</p>}
            {humans.map((p) => (
              <Checkbox
                key={p.id}
                label={p.displayName}
                checked={node.approverIds.includes(p.id)}
                onChange={(e) => set({ approverIds: e.target.checked ? [...node.approverIds, p.id] : node.approverIds.filter((x) => x !== p.id) })}
              />
            ))}
            <p className="ui-field-hint">Leave empty when the step needs no approval.</p>
          </fieldset>
        </>
      )}
      {node.kind !== 'end' && (
        <SelectField
          label="Next step"
          value={next}
          onChange={(e) => setGraph(e.target.value ? connect(graph, node.id, e.target.value, 'next') : disconnect(graph, node.id, 'next'))}
          options={[{ value: '', label: 'None' }, ...graph.nodes.filter((n) => n.id !== node.id && n.kind !== 'start').map((n) => ({ value: n.id, label: n.title }))]}
        />
      )}
      {node.kind === 'step' && (
        <SelectField
          label="Request changes sends work back to"
          value={back}
          onChange={(e) => setGraph(e.target.value ? connect(graph, node.id, e.target.value, 'request_changes') : disconnect(graph, node.id, 'request_changes'))}
          options={[
            { value: '', label: 'Nowhere (no request changes)' },
            ...earlierSteps.map((n) => ({ value: n.id, label: n.title })),
            ...(back && !earlierSteps.some((n) => n.id === back) ? [{ value: back, label: `${title(back)} (not an earlier step)` }] : []),
          ]}
        />
      )}
    </div>
  )
}

/** Keeps the text as typed (blank lines included) and stores the non-empty lines. */
function EvidenceField({ evidence, onChange }: { evidence: string[]; onChange: (lines: string[]) => void }) {
  const [text, setText] = useState(evidence.join('\n'))
  return (
    <TextArea
      label="Evidence"
      hint="What must be attached before the step finishes, one per line (up to 10)."
      rows={3}
      value={text}
      onChange={(e) => {
        setText(e.target.value)
        onChange(e.target.value.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 10))
      }}
    />
  )
}

// ---------- keyboard list ----------

/** The main path as a list: the keyboard way to add, insert, reorder and remove steps. */
function StepList({ graph, selection, onSelect, onChange }: { graph: WorkflowGraph; selection: Selection; onSelect: (s: Selection) => void; onChange: (g: WorkflowGraph) => void }) {
  const path = orderedNodes(graph)
  const end = graph.nodes.find((n) => n.kind === 'end')
  const selected = selection && 'node' in selection ? selection.node : null
  const apply = (result: { graph: WorkflowGraph; id: string }) => {
    onChange(result.graph)
    onSelect({ node: result.id })
  }
  return (
    <section className="resource-panel" aria-labelledby="wf-steps-title">
      <div className="resource-panel-head">
        <h2 id="wf-steps-title" className="resource-panel-title">
          Steps in order
        </h2>
        {end && (
          <Button size="sm" icon={Plus} onClick={() => apply(insertStepBefore(graph, end.id))}>
            Add step
          </Button>
        )}
      </div>
      <ol className="wf-steps">
        {path.map((n, i) => (
          <li key={n.id} className={selected === n.id ? 'is-selected' : undefined}>
            <Button size="sm" variant="ghost" aria-pressed={selected === n.id} onClick={() => onSelect({ node: n.id })}>
              {KIND_LABEL[n.kind]}: {n.title}
            </Button>
            {n.kind === 'step' && (
              <span className="wf-step-actions">
                <IconButton size="sm" icon={ArrowUp} label={`Move ${n.title} earlier`} disabled={path[i - 1]?.kind !== 'step'} onClick={() => onChange(moveStep(graph, n.id, -1))} />
                <IconButton size="sm" icon={ArrowDown} label={`Move ${n.title} later`} disabled={path[i + 1]?.kind !== 'step'} onClick={() => onChange(moveStep(graph, n.id, 1))} />
                <IconButton
                  size="sm"
                  icon={Trash2}
                  label={`Remove ${n.title}`}
                  onClick={() => {
                    onChange(removeStep(graph, n.id))
                    if (selected === n.id) onSelect(null)
                  }}
                />
              </span>
            )}
            {n.kind !== 'end' && (
              <IconButton size="sm" icon={Plus} label={`Insert a step after ${n.title}`} onClick={() => apply(insertStepAfter(graph, n.id))} />
            )}
          </li>
        ))}
      </ol>
    </section>
  )
}
