import { useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, Lock, Workflow as WorkflowIcon } from 'lucide-react'
import type { Task } from '../../shared/contracts'
import type { WorkflowRun, WorkflowRunStep, WorkflowStepStatus } from '../../shared/workflows'
import { client } from '../api'
import { ActorBadge, formatDate } from '../components/ui'
import { useCapability } from '../hooks'
import { errorText } from '../tasks/TaskDetail'
import { Badge, Banner, Button, FieldMessage, Icon, SelectField, Skeleton, Table, type Tone } from '../ui'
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
                <td>{s.lockedReason ?? (s.status === 'done' ? '—' : s.evidence.length ? `Evidence: ${s.evidence.join(', ')}` : 'The step’s task')}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      </section>
      <SpecReview run={r} />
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
