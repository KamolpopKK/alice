import { useState, type FormEvent } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import { native, isNativeError, type CommitPreview } from '../desktop/native'
import { Badge, Banner, Button, Checkbox, Skeleton, TextArea } from '../ui'

const short = (sha: string | null) => (sha ? sha.slice(0, 8) : 'no commits yet')
const text = (e: unknown) => (isNativeError(e) ? e.message : String(e))

/**
 * Desktop only: review the files and diffs, pick what to commit and write the message. The core checks
 * the branch, HEAD and each file again before committing, records only the picked files and never pushes.
 */
export function CommitReview({ profile, projectId, onDone, onCancel }: { profile: string; projectId: string; onDone: (sha: string) => void; onCancel: () => void }) {
  const preview = useQuery({ queryKey: ['commit-preview', profile, projectId], queryFn: () => native.checkoutCommitPreview(profile, projectId), retry: false, refetchOnWindowFocus: false })
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [message, setMessage] = useState('')
  const [stale, setStale] = useState<string | null>(null)
  const commit = useMutation({
    mutationFn: (p: CommitPreview) =>
      native.checkoutCommit(profile, projectId, {
        message,
        branch: p.branch,
        headSha: p.headSha,
        files: p.files.filter((f) => picked.has(f.path)).map((f) => ({ path: f.path, fingerprint: f.fingerprint })),
      }),
    onSuccess: (r) => onDone(r.commitSha),
    onError: (e) => {
      // ของจริงเปลี่ยนไปหลังดู: โหลดใหม่ ให้เลือกและยืนยันใหม่
      if (isNativeError(e) && e.code === 'CHECKOUT_CHANGED') {
        setStale(e.message)
        setPicked(new Set())
        void preview.refetch()
      }
    },
  })
  if (preview.isLoading) return <Skeleton lines={3} />
  if (preview.error || !preview.data)
    return (
      <Banner tone="danger" title="The files could not be read" action={<Button onClick={onCancel}>Close</Button>}>
        {text(preview.error)}
      </Banner>
    )
  const p = preview.data
  const toggle = (path: string, on: boolean) => setPicked((s) => (on ? new Set(s).add(path) : new Set([...s].filter((x) => x !== path))))
  const submit = (e: FormEvent) => {
    e.preventDefault()
    setStale(null)
    commit.mutate(p)
  }
  const ready = picked.size > 0 && message.trim().length > 0
  return (
    <form className="commit-review" onSubmit={submit} aria-label="Review and commit">
      <p className="resource-meta">
        Commit to <code>{p.branch}</code> on top of <code>{short(p.headSha)}</code> in <code>{p.path}</code>
        {p.remoteProject && <> ({p.remoteProject})</>}. Nothing is pushed.
      </p>
      {stale && <Banner tone="warning" title="Something changed since you reviewed it">{stale}</Banner>}
      {p.files.length === 0 && <p className="resource-meta">No files differ from the last commit.</p>}
      <ul className="commit-files">
        {p.files.map((f) => (
          <li key={f.path}>
            <Checkbox
              label={
                <>
                  <code>{f.previousPath ? `${f.previousPath} → ${f.path}` : f.path}</code> <Badge>{f.change}</Badge>
                  {f.staged && <Badge tone="info">staged</Badge>}
                </>
              }
              checked={picked.has(f.path)}
              onChange={(e) => toggle(f.path, e.target.checked)}
            />
            <details>
              <summary>Diff</summary>
              <pre className="spec-source commit-diff">{f.diff || '(no text difference)'}</pre>
              {f.diffTruncated && <p className="resource-meta">The diff is long; only the start is shown.</p>}
            </details>
          </li>
        ))}
      </ul>
      {p.blocked.length > 0 && (
        <Banner tone="warning" title="Not included">
          {p.blocked.map((b) => b.path).join(', ')} {p.blocked.length === 1 ? 'has' : 'have'} a merge conflict. Resolve it in your editor first.
        </Banner>
      )}
      <TextArea label="Commit message" value={message} onChange={(e) => setMessage(e.target.value)} required rows={3} />
      {commit.error && !stale && <Banner tone="danger">{text(commit.error)}</Banner>}
      <div className="resource-actions">
        <Button type="submit" variant="primary" disabled={!ready || commit.isPending}>
          {commit.isPending ? 'Committing…' : `Commit ${picked.size} file${picked.size === 1 ? '' : 's'}`}
        </Button>
        <Button variant="ghost" onClick={onCancel} disabled={commit.isPending}>
          Cancel
        </Button>
      </div>
    </form>
  )
}
