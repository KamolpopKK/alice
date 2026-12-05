import { useState, type FormEvent } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { native, isNativeError, type PublishPreview, type PublishResult } from '../desktop/native'
import { Badge, Banner, Button, Skeleton, TextArea, TextField } from '../ui'

const short = (sha: string | null) => (sha ? sha.slice(0, 8) : '—')
const text = (e: unknown) => (isNativeError(e) ? e.message : String(e))

/** After the push: the merge request, or — when it could not be confirmed — a way to open it without pushing again. */
export function PublishOutcome({ result, onCheck }: { result: PublishResult; onCheck: () => void }) {
  if (result.mergeRequest)
    return (
      <Banner tone="success" title={result.reused ? 'Pushed to the open merge request' : 'Pushed and opened a Draft merge request'}>
        <code>{short(result.pushedSha)}</code> is on <code>{result.branch}</code>.{' '}
        <a href={result.mergeRequest.webUrl} target="_blank" rel="noreferrer">
          !{result.mergeRequest.iid} {result.mergeRequest.title}
        </a>
      </Banner>
    )
  return (
    <Banner
      tone="warning"
      title="Pushed — the merge request is not confirmed yet"
      action={
        <>
          {result.newMergeRequestUrl && <Button onClick={() => void native.openExternal(result.newMergeRequestUrl!)}>Open merge request on GitLab</Button>}
          <Button variant="ghost" onClick={onCheck}>
            Check again
          </Button>
        </>
      }
    >
      <code>{short(result.pushedSha)}</code> is on <code>{result.branch}</code>, but GitLab did not show a merge request for it. Nothing will be pushed again; open it on GitLab or check again.
    </Banner>
  )
}

/**
 * Desktop only: review the remote, branches and every commit, then push (never forced). A new branch needs
 * a title and description for its Draft MR; an existing merge request is reused as it is. Never merges.
 */
export function PublishReview({ profile, projectId, onDone, onCancel }: { profile: string; projectId: string; onDone: (r: PublishResult) => void; onCancel: () => void }) {
  const preview = useQuery({ queryKey: ['publish-preview', profile, projectId], queryFn: () => native.checkoutPublishPreview(profile, projectId), retry: false, refetchOnWindowFocus: false })
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  const [stale, setStale] = useState<string | null>(null)
  const publish = useMutation({
    mutationFn: (p: PublishPreview) =>
      native.checkoutPublish(profile, projectId, {
        branch: p.branch,
        headSha: p.headSha,
        remoteHeadSha: p.remoteHeadSha,
        targetBranch: p.targetBranch ?? '',
        title: p.mergeRequest ? null : title,
        description: p.mergeRequest ? null : description,
      }),
    onSuccess: onDone,
    onError: (e) => {
      if (isNativeError(e) && e.code === 'CHECKOUT_CHANGED') {
        setStale(e.message)
        void preview.refetch()
      }
    },
  })
  if (preview.isLoading) return <Skeleton lines={3} />
  if (preview.error || !preview.data)
    return (
      <Banner tone="warning" title="Nothing can be published right now" action={<Button onClick={onCancel}>Close</Button>}>
        {text(preview.error)}
      </Banner>
    )
  const p = preview.data
  const needsDetails = !p.mergeRequest
  const ready = !needsDetails || (title.trim() !== '' && description.trim() !== '')
  const submit = (e: FormEvent) => {
    e.preventDefault()
    setStale(null)
    publish.mutate(p)
  }
  return (
    <form className="commit-review" onSubmit={submit} aria-label="Review and publish">
      <dl className="publish-facts">
        <dt>Remote</dt>
        <dd>
          <code>{p.remote}</code> {p.remoteProject && <>({p.remoteProject})</>}
        </dd>
        <dt>Source branch</dt>
        <dd>
          <code>{p.branch}</code> {p.remoteHeadSha ? <>on the remote at <code>{short(p.remoteHeadSha)}</code></> : <Badge tone="info">new on the remote</Badge>}
        </dd>
        <dt>Target branch</dt>
        <dd>
          <code>{p.targetBranch}</code>
        </dd>
      </dl>
      <p className="resource-meta">
        {p.commitsTotal} commit{p.commitsTotal === 1 ? '' : 's'} will be pushed. Alice never force-pushes or merges.
      </p>
      <ul className="publish-commits">
        {p.commits.map((c) => (
          <li key={c.sha}>
            <code>{short(c.sha)}</code> {c.subject} <span className="resource-meta">· {c.author}</span>
          </li>
        ))}
        {p.commitsTotal > p.commits.length && <li className="resource-meta">and {p.commitsTotal - p.commits.length} older</li>}
      </ul>
      {stale && <Banner tone="warning" title="Something changed since you reviewed it">{stale}</Banner>}
      {p.mergeRequest ? (
        <Banner tone="info" title="This branch already has a merge request">
          The push updates{' '}
          <a href={p.mergeRequest.webUrl} target="_blank" rel="noreferrer">
            !{p.mergeRequest.iid} {p.mergeRequest.title}
          </a>
          ; its title and description stay as they are.
        </Banner>
      ) : (
        <>
          <TextField label="Merge request title" value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={255} hint="Opened as a Draft" />
          <TextArea label="Description" value={description} onChange={(e) => setDescription(e.target.value)} required rows={4} />
        </>
      )}
      {publish.error && !stale && <Banner tone="danger">{text(publish.error)}</Banner>}
      <div className="resource-actions">
        <Button type="submit" variant="primary" disabled={!ready || publish.isPending}>
          {publish.isPending ? 'Publishing…' : needsDetails ? 'Push and open Draft MR' : 'Push to the merge request'}
        </Button>
        <Button variant="ghost" onClick={onCancel} disabled={publish.isPending}>
          Cancel
        </Button>
      </div>
    </form>
  )
}
