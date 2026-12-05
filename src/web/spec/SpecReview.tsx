import { useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ExternalLink, GitMerge, RefreshCw } from 'lucide-react'
import type { SpecSnapshot, SpecSnapshotCheckStatus } from '../../shared/product-spec'
import type { WorkflowRun } from '../../shared/workflows'
import { client } from '../api'
import { ActorBadge, formatDate } from '../components/ui'
import { useCapability } from '../hooks'
import { errorText } from '../tasks/TaskDetail'
import { Badge, Button, FieldMessage, Icon, Skeleton, Table, TextField, type Tone } from '../ui'
import './spec.css'

const CHECK: Record<SpecSnapshotCheckStatus, { label: string; tone: Tone }> = {
  current: { label: 'Spec matches the review', tone: 'success' },
  changed: { label: 'Spec changed since the review', tone: 'warning' },
  unverifiable: { label: 'Revision could not be verified', tone: 'danger' },
}

const short = (sha: string) => sha.slice(0, 12)

/** One recorded revision: the merge request, its commits, the spec files and the live diff on demand. */
function Snapshot({ run, snapshot, latest }: { run: WorkflowRun; snapshot: SpecSnapshot; latest: boolean }) {
  const [showDiff, setShowDiff] = useState(false)
  const diff = useQuery({ queryKey: ['spec-diff', run.id, snapshot.id], queryFn: () => client.productSpec.diff(run.id, snapshot.id), enabled: showDiff, retry: false })
  const check = useQuery({ queryKey: ['spec-check', run.id, snapshot.id], queryFn: () => client.productSpec.check(run.id, snapshot.id), enabled: latest, retry: false })
  const mr = snapshot.mergeRequest
  return (
    <article className="spec-snapshot" aria-label={`Merge request !${mr.iid} at ${short(snapshot.headSha)}`}>
      <div className="resource-meta-row">
        <a href={mr.webUrl} target="_blank" rel="noreferrer">
          <Icon icon={GitMerge} size="sm" /> !{mr.iid} {mr.title} <Icon icon={ExternalLink} size="sm" />
        </a>
        {mr.draft && <Badge tone="neutral">Draft</Badge>}
        {latest && check.data && <Badge tone={CHECK[check.data.status].tone}>{CHECK[check.data.status].label}</Badge>}
        {latest && (
          <Button size="sm" variant="ghost" icon={RefreshCw} loading={check.isFetching} onClick={() => void check.refetch()}>
            Check again
          </Button>
        )}
      </div>
      <p className="resource-meta">
        {mr.sourceBranch} → {mr.targetBranch} · base {short(snapshot.baseSha)} · head {short(snapshot.headSha)} · linked {formatDate(snapshot.createdAt)}
        {snapshot.createdBy && (
          <>
            {' '}
            by <ActorBadge actor={snapshot.createdBy} />
          </>
        )}
      </p>
      {latest && check.data && check.data.status !== 'current' && (
        <p className="resource-meta" role="status">
          {check.data.message}
          {check.data.changedPaths.length > 0 && `: ${check.data.changedPaths.join(', ')}`}
        </p>
      )}
      {check.error && <FieldMessage tone="error">{errorText(check.error)}</FieldMessage>}
      {snapshot.files.length === 0 ? (
        <p className="resource-meta">This merge request changes no spec files.</p>
      ) : (
        <Table caption={`Spec files changed by !${mr.iid}`}>
          <thead>
            <tr>
              <th scope="col">File</th>
              <th scope="col">Change</th>
              <th scope="col">Before</th>
              <th scope="col">After</th>
            </tr>
          </thead>
          <tbody>
            {snapshot.files.map((f) => (
              <tr key={f.path}>
                <td>
                  <code>{f.path}</code>
                  {f.previousPath && <span className="resource-meta"> (was {f.previousPath})</span>}
                </td>
                <td>{f.change}</td>
                <td>{f.before ? <code title={f.before}>{f.before.slice(7, 19)}</code> : '—'}</td>
                <td>{f.after ? <code title={f.after}>{f.after.slice(7, 19)}</code> : '—'}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      {snapshot.files.length > 0 && (
        <Button size="sm" onClick={() => setShowDiff(!showDiff)} aria-expanded={showDiff}>
          {showDiff ? 'Hide diff' : 'Show diff'}
        </Button>
      )}
      {showDiff && diff.isLoading && <Skeleton lines={4} />}
      {showDiff && diff.error && <FieldMessage tone="error">{errorText(diff.error)}</FieldMessage>}
      {showDiff &&
        diff.data?.files.map((f) => (
          <section key={f.path} aria-label={`Diff of ${f.path}`}>
            <h4 className="task-section-title">
              <code>{f.path}</code>
            </h4>
            <pre className="spec-diff">
              {f.diff.split('\n').map((line, i) => (
                <span key={i} className={line.startsWith('+') ? 'spec-diff-line spec-diff-add' : line.startsWith('-') ? 'spec-diff-line spec-diff-del' : 'spec-diff-line'}>
                  {line || ' '}
                </span>
              ))}
            </pre>
          </section>
        ))}
    </article>
  )
}

/** Run View section: the spec revision under review, linked from a merge request on GitLab. */
export function SpecReview({ run }: { run: WorkflowRun }) {
  const enabled = useCapability('spec-merge-requests')
  const qc = useQueryClient()
  const binding = useQuery({ queryKey: ['spec-binding', run.projectId], queryFn: () => client.productSpec.binding(run.projectId), enabled })
  const canRead = Boolean(binding.data?.canRead)
  const snapshots = useQuery({ queryKey: ['spec-snapshots', run.id], queryFn: () => client.productSpec.snapshots(run.id), enabled: enabled && canRead })
  const [iid, setIid] = useState('')
  const link = useMutation({
    mutationFn: () => client.productSpec.linkMergeRequest(run.id, Number(iid)),
    onSuccess: () => {
      setIid('')
      void qc.invalidateQueries({ queryKey: ['spec-snapshots', run.id] })
      void qc.invalidateQueries({ queryKey: ['spec-check', run.id] })
    },
  })
  if (!enabled || binding.isLoading || !binding.data?.connected) return null
  const submit = (e: FormEvent) => {
    e.preventDefault()
    link.mutate()
  }
  return (
    <section className="resource-panel" aria-labelledby="wf-spec-review">
      <h2 id="wf-spec-review" className="resource-panel-title">
        Spec review
      </h2>
      {!canRead ? (
        <p className="resource-meta">This project’s spec is only shown to readers the workspace owner allowed.</p>
      ) : (
        <>
          {run.status === 'active' && (
            <form className="spec-toolbar" onSubmit={submit}>
              <TextField label="Merge request number" inputMode="numeric" pattern="[0-9]+" value={iid} onChange={(e) => setIid(e.target.value)} required />
              <Button type="submit" icon={GitMerge} loading={link.isPending}>
                Link merge request
              </Button>
            </form>
          )}
          {link.error && <FieldMessage tone="error">{errorText(link.error)}</FieldMessage>}
          {snapshots.isLoading && <Skeleton lines={3} />}
          {snapshots.error && <FieldMessage tone="error">{errorText(snapshots.error)}</FieldMessage>}
          {snapshots.data?.length === 0 && <p className="resource-meta">No merge request linked yet. Link the Draft MR that changes the spec.</p>}
          {snapshots.data?.map((s, i) => <Snapshot key={s.id} run={run} snapshot={s} latest={i === 0} />)}
        </>
      )}
    </section>
  )
}
