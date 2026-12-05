import { useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, Lock, Workflow as WorkflowIcon } from 'lucide-react'
import type { Task } from '../../shared/contracts'
import type { WorkflowRun, WorkflowRunStep, WorkflowStepStatus } from '../../shared/workflows'
import { client } from '../api'
import { useMe } from '../auth'
import { ActorBadge, formatDate } from '../components/ui'
import { useCapability } from '../hooks'
import { errorText } from '../tasks/TaskDetail'
import { Badge, Banner, Button, FieldMessage, Icon, SelectField, Skeleton, Table, TextArea, TextField, type Tone } from '../ui'
import { SpecReview } from '../spec/SpecReview'
import { Canvas, type Selection } from './Canvas'
import './workflows.css'

export const STEP_STATUS: Record<WorkflowStepStatus, { label: string; tone: Tone }> = {
  locked: { label: 'Locked', tone: 'neutral' },
  ready: { label: 'Ready', tone: 'info' },
  in_progress: { label: 'In progress', tone: 'brand' },
  waiting_for_review: { label: 'Waiting for review', tone: 'warning' },
  done: { label: 'Done', tone: 'success' },
}

function StepStatus({ status }: { status: WorkflowStepStatus }) {
  return (
    <Badge tone={STEP_STATUS[status].tone} icon={status === 'locked' ? Lock : undefined}>
      {STEP_STATUS[status].label}
    </Badge>
  )
}

/** Approve or request changes on an open review step, for its approvers. With a spec, the latest snapshot is approved. */
function ReviewDecision({ run, step }: { run: WorkflowRun; step: WorkflowRunStep }) {
  const me = useMe()
  const qc = useQueryClient()
  const [note, setNote] = useState('')
  const [commitSha, setCommitSha] = useState('')
  const [unchanged, setUnchanged] = useState('')
  const isVerify = run.steps.slice(0, run.steps.findIndex((s) => s.nodeId === step.nodeId)).some((s) => s.approvers.length > 0)
  const bound = useQuery({ queryKey: ['spec-binding', run.projectId], queryFn: () => client.productSpec.binding(run.projectId) })
  const snapshots = useQuery({ queryKey: ['spec-snapshots', run.id], queryFn: () => client.productSpec.snapshots(run.id), enabled: Boolean(bound.data?.canRead) })
  const decide = useMutation({
    mutationFn: (decision: 'approve' | 'request_changes') =>
      client.workflowRuns.decide(run.id, step.nodeId, {
        decision,
        ...(snapshots.data?.[0] ? { snapshotId: snapshots.data[0].id } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
        ...(decision === 'approve' && isVerify && commitSha.trim() ? { commitSha: commitSha.trim() } : {}),
        ...(decision === 'approve' && !isVerify && unchanged.trim() ? { specUnchanged: { reason: unchanged.trim() } } : {}),
      }),
    onSuccess: (r) => {
      qc.setQueryData(['workflow_run', run.id], r.run)
      void qc.invalidateQueries({ queryKey: ['spec-snapshots', run.id] })
      setNote('')
    },
  })
  const open = run.status === 'active' && (step.status === 'ready' || step.status === 'in_progress')
  if (!open || !step.approvers.some((a) => a.id === me.id)) return null
  return (
    <div className="wf-decision">
      <h3 className="task-section-title">Your decision</h3>
      {bound.data?.connected && snapshots.data?.[0] && (
        <p className="resource-meta">
          Approves the spec at merge request !{snapshots.data[0].mergeRequest.iid}, head {snapshots.data[0].headSha.slice(0, 12)}. Alice checks it with GitLab first.
        </p>
      )}
      {isVerify && <TextField label="Code commit verified" hint="The commit SHA your approval rests on; Alice confirms it with GitLab" value={commitSha} onChange={(e) => setCommitSha(e.target.value)} />}
      {!isVerify && bound.data?.connected && snapshots.data?.length === 0 && (
        <TextArea
          label="Spec needs no change because…"
          hint="For a bug fix or refactor: approve the spec as it is on its branch, without a merge request"
          rows={2}
          value={unchanged}
          onChange={(e) => setUnchanged(e.target.value)}
        />
      )}
      <TextArea label="Note (optional)" rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
      <div className="resource-actions">
        <Button variant="primary" loading={decide.isPending && decide.variables === 'approve'} onClick={() => decide.mutate('approve')}>
          Approve
        </Button>
        {step.requestChangesTo && (
          <Button loading={decide.isPending && decide.variables === 'request_changes'} onClick={() => decide.mutate('request_changes')}>
            Request changes
          </Button>
        )}
      </div>
      {decide.error && <FieldMessage tone="error">{errorText(decide.error)}</FieldMessage>}
    </div>
  )
}

/** What one step needs: who does it, who approves, the evidence, and where work goes next. */
function StepDetails({ run, step }: { run: WorkflowRun; step: WorkflowRunStep }) {
  const title = (id: string | null) => (id ? (run.graph.nodes.find((n) => n.id === id)?.title ?? id) : null)
  const next = title(step.nextNodeId)
  return (
    <div className="wf-settings">
      <h2 className="resource-panel-title">{step.title}</h2>
      <div className="resource-meta-row">
        <StepStatus status={step.status} />
        {step.round > 1 && <span className="resource-meta">Round {step.round}</span>}
      </div>
      {step.lockedReason && <p className="resource-meta">{step.lockedReason}.</p>}
      {step.blockedReason && (
        <p className="wf-notice" role="status">
          {step.blockedReason}.
        </p>
      )}
      <dl className="task-detail-meta">
        <dt>Who does it</dt>
        <dd>{step.task?.assignee ? <ActorBadge actor={step.task.assignee} /> : step.assignee ? <ActorBadge actor={step.assignee} /> : 'Not set'}</dd>
        <dt>Approved by</dt>
        <dd>{step.approvers.length ? step.approvers.map((a) => <ActorBadge key={a.id} actor={a} />) : 'No approval needed'}</dd>
        {step.skill && (
          <>
            <dt>Skill</dt>
            <dd>
              <code>{step.skill}</code>
            </dd>
          </>
        )}
        <dt>Task</dt>
        <dd>{step.task ? <Link to={`/tasks/${step.task.id}`}>{step.task.title}</Link> : 'Opens when the step before it is done'}</dd>
        <dt>When done</dt>
        <dd>{next === 'End' || !next ? 'The workflow ends' : `Goes to “${next}”`}</dd>
        {step.requestChangesTo && (
          <>
            <dt>Request changes</dt>
            <dd>Returns to “{title(step.requestChangesTo)}”</dd>
          </>
        )}
      </dl>
      <ReviewDecision run={run} step={step} />
      {run.decisions.some((d) => d.nodeId === step.nodeId) && (
        <>
          <h3 className="task-section-title">Decisions</h3>
          <ul className="wf-issues">
            {run.decisions
              .filter((d) => d.nodeId === step.nodeId)
              .map((d) => (
                <li key={d.id}>
                  Round {d.round}: {d.decision === 'approved' ? 'approved' : 'changes requested'} by <ActorBadge actor={d.decidedBy} /> {formatDate(d.decidedAt)}
                  {d.headSha && <> at spec {d.headSha.slice(0, 12)}</>}
                  {d.evidenceCommitSha && <>, code {d.evidenceCommitSha.slice(0, 12)}</>}
                  {d.specUnchangedReason && <> (spec unchanged: {d.specUnchangedReason})</>}
                  {d.note && <> — {d.note}</>}
                </li>
              ))}
          </ul>
        </>
      )}
      <h3 className="task-section-title">Evidence</h3>
      {step.evidence.length ? (
        <ul className="wf-issues">
          {step.evidence.map((e) => (
            <li key={e}>{e}</li>
          ))}
        </ul>
      ) : (
        <p className="resource-meta">No evidence required.</p>
      )}
    </div>
  )
}

/** Merged (confirmed by GitLab) and Live (confirmed by a person), tracked apart from the steps. */
function Delivery({ run }: { run: WorkflowRun }) {
  const qc = useQueryClient()
  const [iid, setIid] = useState('')
  const [note, setNote] = useState('')
  const onSuccess = (r: { run: WorkflowRun }) => qc.setQueryData(['workflow_run', run.id], r.run)
  const merged = useMutation({ mutationFn: () => client.workflowRuns.markMerged(run.id, { mergeRequestIid: Number(iid) }), onSuccess })
  const live = useMutation({ mutationFn: () => client.workflowRuns.markLive(run.id, { note: note.trim() }), onSuccess })
  if (run.status === 'canceled') return null
  const d = run.delivery
  return (
    <section className="resource-panel" aria-labelledby="wf-delivery">
      <h2 id="wf-delivery" className="resource-panel-title">
        Delivery
      </h2>
      <dl className="task-detail-meta">
        <dt>Merged</dt>
        <dd>
          {d.merged ? (
            <>
              !{d.merged.mergeRequestIid}
              {d.merged.mergeCommitSha && <> at {d.merged.mergeCommitSha.slice(0, 12)}</>}, {formatDate(d.merged.at)} {d.merged.by && <ActorBadge actor={d.merged.by} />}
            </>
          ) : (
            'Not yet'
          )}
        </dd>
        <dt>Live</dt>
        <dd>{d.live ? <>{d.live.note}, {formatDate(d.live.at)} {d.live.by && <ActorBadge actor={d.live.by} />}</> : 'Not yet'}</dd>
      </dl>
      {!d.merged && (
        <form
          className="spec-toolbar"
          onSubmit={(e) => {
            e.preventDefault()
            merged.mutate()
          }}
        >
          <TextField label="Merged merge request number" inputMode="numeric" pattern="[0-9]+" value={iid} onChange={(e) => setIid(e.target.value)} required />
          <Button type="submit" loading={merged.isPending}>
            Record merged
          </Button>
        </form>
      )}
      {merged.error && <FieldMessage tone="error">{errorText(merged.error)}</FieldMessage>}
      {d.merged && !d.live && (
        <form
          className="spec-toolbar"
          onSubmit={(e) => {
            e.preventDefault()
            live.mutate()
          }}
        >
          <TextField label="Where it is live" value={note} onChange={(e) => setNote(e.target.value)} required />
          <Button type="submit" loading={live.isPending}>
            Confirm live
          </Button>
        </form>
      )}
      {live.error && <FieldMessage tone="error">{errorText(live.error)}</FieldMessage>}
    </section>
  )
}

/** Run View: where the work is, who it waits for, what evidence each step needs and where it goes next. */
export function WorkflowRunPage() {
  const { runId = '' } = useParams()
  const run = useQuery({ queryKey: ['workflow_run', runId], queryFn: () => client.workflowRuns.get(runId) })
  const [selection, setSelection] = useState<Selection>(null)
  if (run.isLoading)
    return (
      <div className="page resource-page">
        <Skeleton lines={8} />
      </div>
    )
  if (run.error || !run.data)
    return (
      <div className="page resource-page">
        <Banner tone="danger" title="This workflow run could not be opened">
          {run.error ? errorText(run.error) : 'Workflow run not found'}
        </Banner>
      </div>
    )
  const r = run.data
  const selectedId = selection && 'node' in selection ? selection.node : r.currentNodeId
  const selected = r.steps.find((s) => s.nodeId === selectedId) ?? r.steps.find((s) => s.nodeId === r.currentNodeId) ?? r.steps[0]
  const byNode = new Map(r.steps.map((s) => [s.nodeId, s]))
  const current = r.steps.find((s) => s.nodeId === r.currentNodeId)
  return (
    <div className="page resource-page wf-page">
      <div className="resource-head">
        <div className="resource-title">
          <span className="resource-icon">
            <Icon icon={WorkflowIcon} />
          </span>
          <div>
            <p className="resource-meta">
              <Link to={`/tasks/${r.task.id}`}>
                <Icon icon={ArrowLeft} size="sm" /> {r.task.title}
              </Link>
            </p>
            <h1>
              {r.template.name} for “{r.task.title}”
            </h1>
            <div className="resource-meta-row">
              <Badge tone="info">Version {r.version.version}</Badge>
              <Badge tone={r.status === 'active' ? 'brand' : r.status === 'done' ? 'success' : 'neutral'}>{r.status === 'active' ? 'Running' : r.status === 'done' ? 'Done' : 'Canceled'}</Badge>
              <span className="resource-meta">
                Started {formatDate(r.startedAt)}
                {r.startedBy && (
                  <>
                    {' '}
                    by <ActorBadge actor={r.startedBy} />
                  </>
                )}
              </span>
            </div>
          </div>
        </div>
      </div>
      {current && (
        <p className="wf-notice" role="status">
          Now at “{current.title}” ({STEP_STATUS[current.status].label.toLowerCase()}), {current.task?.assignee ? `with ${current.task.assignee.displayName}` : 'not assigned yet'}.
        </p>
      )}
      <div className="wf-layout">
        <Canvas
          graph={r.graph}
          readOnly
          label="Workflow run"
          selection={{ node: selected?.nodeId ?? '' }}
          onSelect={setSelection}
          status={(n) => {
            const step = byNode.get(n.id)
            return step ? <span className="wf-node-status">{step.status === 'locked' && <Icon icon={Lock} size="sm" />} {STEP_STATUS[step.status].label}</span> : null
          }}
        />
        <aside className="resource-panel wf-panel" aria-label="Step details">
          {selected ? <StepDetails run={r} step={selected} /> : <p className="resource-meta">This version has no steps.</p>}
        </aside>
      </div>
      <section className="resource-panel" aria-labelledby="wf-run-steps">
        <h2 id="wf-run-steps" className="resource-panel-title">
          Steps
        </h2>
        <Table caption="Steps of this run">
          <thead>
            <tr>
              <th scope="col">Step</th>
              <th scope="col">Status</th>
              <th scope="col">Who</th>
              <th scope="col">Waiting for</th>
            </tr>
          </thead>
          <tbody>
            {r.steps.map((s) => (
              <tr key={s.nodeId}>
                <td>
                  <Button size="sm" variant="ghost" aria-pressed={s.nodeId === selected?.nodeId} onClick={() => setSelection({ node: s.nodeId })}>
                    {s.title}
                  </Button>
                </td>
                <td>
                  <StepStatus status={s.status} />
                </td>
                <td>{s.task?.assignee ? <ActorBadge actor={s.task.assignee} /> : s.assignee ? <ActorBadge actor={s.assignee} /> : 'Not set'}</td>
                <td>{s.lockedReason ?? s.blockedReason ?? (s.status === 'done' ? '—' : s.evidence.length ? `Evidence: ${s.evidence.join(', ')}` : 'The step’s task')}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      </section>
      <SpecReview run={r} />
      <Delivery run={r} />
    </div>
  )
}

/** Task Detail section: the run this task belongs to, or a way to start one from a published template. */
export function TaskWorkflowSection({ task }: { task: Task }) {
  const enabled = useCapability('workflow-runs')
  const qc = useQueryClient()
  const workflow = useQuery({ queryKey: ['task-workflow', task.id], queryFn: () => client.workflowRuns.forTask(task.id), enabled })
  const canStart = enabled && workflow.data === null && !task.archivedAt && task.status !== 'done' && task.status !== 'canceled'
  const templates = useQuery({ queryKey: ['workflow-templates', task.project.id], queryFn: () => client.workflowTemplates.list(task.project.id), enabled: canStart })
  const [templateId, setTemplateId] = useState('')
  const start = useMutation({
    mutationFn: (id: string) => client.workflowRuns.start(id, { taskId: task.id }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['task-workflow', task.id] })
      void qc.invalidateQueries({ queryKey: ['tasks'] })
    },
  })
  if (!enabled || workflow.isLoading) return null
  const headingId = `task-workflow-${task.id}`
  const w = workflow.data
  if (!w) {
    const published = (templates.data ?? []).filter((t) => t.latestVersion)
    if (!canStart || published.length === 0) return null
    const chosen = templateId || published[0].id
    return (
      <section className="task-section" aria-labelledby={headingId}>
        <h2 id={headingId} className="task-section-title">
          Workflow
        </h2>
        <div className="wf-start">
          <SelectField
            label="Follow a workflow"
            value={chosen}
            onChange={(e) => setTemplateId(e.target.value)}
            options={published.map((t) => ({ value: t.id, label: `${t.name} (version ${t.latestVersion!.version})` }))}
          />
          <Button
            loading={start.isPending}
            onClick={() => start.mutate(chosen)}
          >
            Start workflow
          </Button>
        </div>
        {start.error && <FieldMessage tone="error">{errorText(start.error)}</FieldMessage>}
      </section>
    )
  }
  const run = w.run
  const current = run.steps.find((s) => s.nodeId === run.currentNodeId)
  const mine = w.role === 'step' ? run.steps.find((s) => s.nodeId === w.nodeId) : undefined
  return (
    <section className="task-section" aria-labelledby={headingId}>
      <h2 id={headingId} className="task-section-title">
        Workflow
      </h2>
      <p>
        {w.role === 'step' && mine ? (
          <>
            Step “{mine.title}” of <Link to={`/workflow-runs/${run.id}`}>{run.template.name}</Link> for <Link to={`/tasks/${run.task.id}`}>{run.task.title}</Link> (version {run.version.version}).
          </>
        ) : (
          <>
            Follows <Link to={`/workflow-runs/${run.id}`}>{run.template.name}</Link>, version {run.version.version}.
          </>
        )}
      </p>
      <ol className="wf-run-steps">
        {run.steps.map((s) => (
          <li key={s.nodeId} aria-current={s.nodeId === current?.nodeId ? 'step' : undefined}>
            {s.task ? <Link to={`/tasks/${s.task.id}`}>{s.title}</Link> : s.title} <StepStatus status={s.status} />
          </li>
        ))}
      </ol>
    </section>
  )
}
