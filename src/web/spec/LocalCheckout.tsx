import { useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { FolderGit2, RefreshCw } from 'lucide-react'
import type { Project } from '../../shared/contracts'
import { native, type CheckoutStage, type CheckoutStatus } from '../desktop/native'
import { errorText } from '../tasks/TaskDetail'
import { CommitReview } from './CommitReview'
import { PublishOutcome, PublishReview } from './PublishReview'
import type { PublishResult } from '../desktop/native'
import { Badge, Banner, Button, ConfirmDialog, Skeleton, TextField, type Tone } from '../ui'

const STAGES: Record<CheckoutStage, { label: string; tone: Tone }> = {
  uncommitted: { label: 'Not committed', tone: 'warning' },
  unpushed: { label: 'Committed, not pushed', tone: 'warning' },
  pushed: { label: 'Pushed, no merge request', tone: 'info' },
  merge_request: { label: 'Merge request open', tone: 'success' },
  unverifiable: { label: 'Can’t confirm yet', tone: 'neutral' },
}

const short = (sha: string | null) => (sha ? sha.slice(0, 8) : '—')

function nativeText(e: unknown): string {
  return typeof e === 'object' && e !== null && 'message' in e ? String((e as { message: unknown }).message) : errorText(e)
}

function StatusView({ s }: { s: CheckoutStatus }) {
  const stage = STAGES[s.stage]
  return (
    <div className="checkout-status">
      <p className="resource-meta">
        <Badge tone={stage.tone}>{stage.label}</Badge> <code>{s.branch ?? 'detached HEAD'}</code> at <code>{short(s.headSha)}</code>
        {s.remote && (
          <>
            {' '}
            · remote <code>{s.remote}</code>
            {s.remoteProject && <> ({s.remoteProject})</>}
          </>
        )}
      </p>
      <ul className="checkout-facts">
        <li>
          {s.changesTotal === 0 ? 'No files differ from the last commit' : `${s.changesTotal} file${s.changesTotal === 1 ? '' : 's'} not committed`}
        </li>
        {s.unpushed !== null && <li>{s.unpushed === 0 ? 'Every commit is on the remote branch' : `${s.unpushed} commit${s.unpushed === 1 ? '' : 's'} not pushed`}</li>}
        {s.behind !== null && s.behind > 0 && <li>The remote branch has {s.behind} commit{s.behind === 1 ? '' : 's'} not in this checkout</li>}
        {s.remoteHeadSha && (
          <li>
            Remote branch at <code>{short(s.remoteHeadSha)}</code> ({s.remoteSource === 'gitlab' ? 'confirmed by GitLab through Alice' : 'checked with this Mac’s Git'})
          </li>
        )}
        {s.mergeRequests.map((mr) => (
          <li key={mr.iid}>
            <a href={mr.webUrl} target="_blank" rel="noreferrer">
              !{mr.iid} {mr.title}
            </a>{' '}
            → <code>{mr.targetBranch}</code> {mr.draft && <Badge>Draft</Badge>}
          </li>
        ))}
      </ul>
      {s.notes.length > 0 && (
        <Banner tone="info" title="Not everything could be confirmed">
          {s.notes.join('. ')}
        </Banner>
      )}
      {s.changes.length > 0 && (
        <details className="checkout-files">
          <summary>Files not committed</summary>
          <ul>
            {s.changes.map((c) => (
              <li key={c.path}>
                <code>{c.path}</code> <span className="resource-meta">{c.change}{c.staged ? ', staged' : ''}</span>
              </li>
            ))}
            {s.changesTotal > s.changes.length && <li className="resource-meta">and {s.changesTotal - s.changes.length} more</li>}
          </ul>
        </details>
      )}
    </div>
  )
}

/**
 * Desktop only: the person's checkout of the spec repository on this Mac. Git runs in the native core
 * with fixed commands; the folder, file names and diffs stay on this machine.
 */
export function LocalCheckout({ project }: { project: Project }) {
  const qc = useQueryClient()
  const profile = useQuery({ queryKey: ['desktop-profile'], queryFn: async () => (await native.profiles()).active, staleTime: Infinity })
  const key = ['checkout-status', profile.data, project.id]
  const status = useQuery({
    queryKey: key,
    queryFn: () => native.checkoutStatus(profile.data!, project.id),
    enabled: !!profile.data,
    retry: false,
    refetchOnWindowFocus: true,
  })
  const [folder, setFolder] = useState('')
  const [changing, setChanging] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [committing, setCommitting] = useState(false)
  const [committed, setCommitted] = useState<string | null>(null)
  const [publishing, setPublishing] = useState(false)
  const [published, setPublished] = useState<PublishResult | null>(null)
  const bind = useMutation({
    mutationFn: () => native.checkoutBind(profile.data!, project.id, folder),
    onSuccess: () => {
      setChanging(false)
      setFolder('')
      void qc.invalidateQueries({ queryKey: key })
    },
  })
  const unbind = useMutation({
    mutationFn: () => native.checkoutUnbind(profile.data!, project.id),
    onSuccess: () => {
      setConfirming(false)
      qc.setQueryData(key, null)
    },
  })
  const submit = (e: FormEvent) => {
    e.preventDefault()
    bind.mutate()
  }
  const bound = !!status.data
  return (
    <section className="resource-panel checkout-panel" aria-label="Checkout on this Mac">
      <h2 className="checkout-title">
        <FolderGit2 size={16} aria-hidden /> Checkout on this Mac
      </h2>
      {status.isLoading && <Skeleton lines={2} />}
      {status.error && (
        <Banner tone="danger" title="The checkout could not be read">
          {nativeText(status.error)}
        </Banner>
      )}
      {status.data && <StatusView s={status.data} />}
      {committed && (
        <Banner tone="success" title="Committed" onDismiss={() => setCommitted(null)}>
          <code>{committed.slice(0, 8)}</code> is on your branch on this Mac. It is not pushed.
        </Banner>
      )}
      {published && <PublishOutcome result={published} onCheck={() => void status.refetch()} />}
      {publishing && profile.data && (
        <PublishReview
          profile={profile.data}
          projectId={project.id}
          onCancel={() => setPublishing(false)}
          onDone={(r) => {
            setPublishing(false)
            setPublished(r)
            void qc.invalidateQueries({ queryKey: key })
          }}
        />
      )}
      {committing && profile.data && (
        <CommitReview
          profile={profile.data}
          projectId={project.id}
          onCancel={() => setCommitting(false)}
          onDone={(sha) => {
            setCommitting(false)
            setCommitted(sha)
            void qc.invalidateQueries({ queryKey: key })
          }}
        />
      )}
      {(!bound || changing) && !status.isLoading ? (
        <form className="spec-form" onSubmit={submit} aria-label="Bind a checkout">
          <p className="resource-meta">Bind your local clone of the spec repository to see what is not committed, not pushed or already in a merge request. The folder stays on this Mac.</p>
          <TextField label="Checkout folder" hint="Full path, like /Users/you/src/project" value={folder} onChange={(e) => setFolder(e.target.value)} required />
          {bind.error && <Banner tone="danger">{nativeText(bind.error)}</Banner>}
          <div className="resource-actions">
            <Button type="submit" variant="primary" disabled={bind.isPending || !folder.trim()}>
              Bind folder
            </Button>
            {changing && (
              <Button variant="ghost" onClick={() => setChanging(false)}>
                Cancel
              </Button>
            )}
          </div>
        </form>
      ) : (
        bound && (
          <div className="resource-actions">
            {!committing && (status.data?.changesTotal ?? 0) > 0 && (
              <Button variant="primary" onClick={() => setCommitting(true)}>
                Review and commit…
              </Button>
            )}
            {!publishing && !committing && (status.data?.unpushed ?? 0) > 0 && (
              <Button
                variant={(status.data?.changesTotal ?? 0) > 0 ? 'secondary' : 'primary'}
                onClick={() => {
                  setPublished(null)
                  setPublishing(true)
                }}
              >
                Publish for review…
              </Button>
            )}
            <Button icon={RefreshCw} onClick={() => void status.refetch()} disabled={status.isFetching}>
              {status.isFetching ? 'Checking…' : 'Check again'}
            </Button>
            <Button variant="ghost" onClick={() => setChanging(true)}>
              Change folder
            </Button>
            <Button variant="ghost" onClick={() => setConfirming(true)}>
              Unbind
            </Button>
          </div>
        )
      )}
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Unbind this checkout?"
        confirmLabel="Unbind"
        busy={unbind.isPending}
        onConfirm={() => unbind.mutate()}
        error={unbind.error ? nativeText(unbind.error) : undefined}
      >
        Alice forgets the folder on this Mac. Nothing in the folder or on GitLab changes.
      </ConfirmDialog>
    </section>
  )
}
