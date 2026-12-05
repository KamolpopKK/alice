import { useState, type FormEvent } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { FileText, GitBranch, Lock, Plug } from 'lucide-react'
import type { Project } from '../../shared/contracts'
import type { SpecBinding, SpecBindingView } from '../../shared/product-spec'
import { client } from '../api'
import { ActorBadge } from '../components/ui'
import { isDesktop } from '../platform'
import { LocalCheckout } from './LocalCheckout'
import { Markdown } from '../components/Markdown'
import { errorText } from '../tasks/TaskDetail'
import { Badge, Banner, Button, Checkbox, ConfirmDialog, EmptyState, FieldMessage, SelectField, Skeleton, TextField } from '../ui'
import './spec.css'

/** Owner form: where the spec lives, which server credential reads it, and who may read it. */
function ConnectForm({ project, view, onDone }: { project: Project; view: SpecBindingView; onDone?: () => void }) {
  const qc = useQueryClient()
  const current: SpecBinding | null = view.binding
  const actors = useQuery({ queryKey: ['actors'], queryFn: () => client.actors.list() })
  const [gitlabProject, setGitlabProject] = useState(current?.gitlabProject ?? '')
  const [specPath, setSpecPath] = useState(current?.specPath ?? 'specs')
  const [defaultBranch, setDefaultBranch] = useState(current?.defaultBranch ?? 'main')
  const [credential, setCredential] = useState(current?.credential ?? view.credentials[0] ?? '')
  const [readerIds, setReaderIds] = useState<string[]>(current?.readers.map((r) => r.id) ?? [])
  const save = useMutation({
    mutationFn: () => client.productSpec.connect(project.id, { gitlabProject, specPath, defaultBranch, credential, readerIds }),
    onSuccess: (v) => {
      qc.setQueryData(['spec-binding', project.id], v)
      void qc.invalidateQueries({ queryKey: ['spec-files', project.id] })
      onDone?.()
    },
  })
  if (view.credentials.length === 0)
    return (
      <Banner tone="info" title="GitLab is not set up on this server">
        Set ALICE_GITLAB_URL and a read-only ALICE_GITLAB_TOKEN_&lt;NAME&gt; on the server, then connect the spec here.
      </Banner>
    )
  const people = (actors.data ?? []).filter((a) => !a.deactivatedAt && !a.isOwner)
  const submit = (e: FormEvent) => {
    e.preventDefault()
    save.mutate()
  }
  return (
    <form className="spec-form" onSubmit={submit} aria-label="Connect the Product Spec">
      <TextField label="GitLab project" hint="Its path, like group/project" value={gitlabProject} onChange={(e) => setGitlabProject(e.target.value)} required />
      <TextField label="Spec folder" hint="Folder in the repository that holds the spec" value={specPath} onChange={(e) => setSpecPath(e.target.value)} required />
      <TextField label="Default branch" value={defaultBranch} onChange={(e) => setDefaultBranch(e.target.value)} required />
      <SelectField
        label="Read with"
        hint="A read-only token configured on the server; the token itself never leaves the server"
        value={credential}
        onChange={(e) => setCredential(e.target.value)}
        options={view.credentials.map((c) => ({ value: c, label: c }))}
      />
      <fieldset className="spec-readers">
        <legend>Who may read it, besides you</legend>
        {people.length === 0 && <p className="resource-meta">No other people or agents yet.</p>}
        {people.map((a) => (
          <Checkbox
            key={a.id}
            label={`${a.displayName}${a.kind === 'agent' ? ' (agent)' : ''}`}
            checked={readerIds.includes(a.id)}
            onChange={(e) => setReaderIds(e.target.checked ? [...readerIds, a.id] : readerIds.filter((x) => x !== a.id))}
          />
        ))}
      </fieldset>
      {save.error && <FieldMessage tone="error">{errorText(save.error)}</FieldMessage>}
      <div className="resource-actions">
        <Button type="submit" variant="primary" icon={Plug} loading={save.isPending}>
          {current ? 'Save connection' : 'Connect spec'}
        </Button>
        {onDone && (
          <Button type="button" variant="ghost" onClick={onDone}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  )
}

/** Files at one ref, and the selected file's content at the commit it was read at. */
function SpecReader({ project, binding }: { project: Project; binding: SpecBinding }) {
  const [refInput, setRefInput] = useState(binding.defaultBranch)
  const [ref, setRef] = useState(binding.defaultBranch)
  const [path, setPath] = useState<string | null>(null)
  const files = useQuery({ queryKey: ['spec-files', project.id, ref], queryFn: () => client.productSpec.files(project.id, ref), retry: false })
  const selected = path ?? files.data?.files.find((f) => /(^|\/)(readme|index|overview)\.md$/i.test(f.path))?.path ?? files.data?.files[0]?.path ?? null
  const sha = files.data?.commitSha
  const file = useQuery({
    queryKey: ['spec-file', project.id, sha, selected],
    queryFn: () => client.productSpec.file(project.id, selected!, sha),
    enabled: Boolean(sha && selected),
    retry: false,
  })
  return (
    <>
      <form
        className="spec-toolbar"
        onSubmit={(e) => {
          e.preventDefault()
          setPath(null)
          setRef(refInput.trim() || binding.defaultBranch)
        }}
      >
        <TextField label="Branch, tag or commit" value={refInput} onChange={(e) => setRefInput(e.target.value)} />
        <Button type="submit" icon={GitBranch}>
          Show
        </Button>
        {sha && <Badge tone="info">Commit {sha.slice(0, 12)}</Badge>}
        <span className="resource-meta">
          {binding.gitlabProject} · {binding.specPath}
        </span>
      </form>
      {files.isLoading && <Skeleton lines={4} />}
      {files.error && (
        <Banner tone="danger" title="The spec could not be read" action={<Button size="sm" onClick={() => void files.refetch()}>Try again</Button>}>
          {errorText(files.error)}
        </Banner>
      )}
      {files.data && files.data.files.length === 0 && <EmptyState title="No files at this ref" icon={FileText} headingLevel={3} />}
      {files.data && files.data.files.length > 0 && (
        <div className="spec-layout">
          <nav className="resource-panel" aria-label="Spec files">
            <ul className="spec-files">
              {files.data.files.map((f) => (
                <li key={f.path}>
                  <Button size="sm" variant="ghost" icon={FileText} aria-current={f.path === selected ? 'page' : undefined} onClick={() => setPath(f.path)}>
                    {f.path}
                  </Button>
                </li>
              ))}
            </ul>
          </nav>
          <article className="resource-panel" aria-label={selected ?? 'Spec file'}>
            {file.isLoading && <Skeleton lines={8} />}
            {file.error && <FieldMessage tone="error">{errorText(file.error)}</FieldMessage>}
            {file.data && (/\.(md|markdown)$/i.test(file.data.path) ? <Markdown source={file.data.content} /> : <pre className="spec-source">{file.data.content}</pre>)}
          </article>
        </div>
      )}
    </>
  )
}

/** The Spec tab of a project: a read-only view of its spec folder in GitLab, for allowed readers. */
export function ProjectSpec({ project }: { project: Project }) {
  const qc = useQueryClient()
  const view = useQuery({ queryKey: ['spec-binding', project.id], queryFn: () => client.productSpec.binding(project.id) })
  const [editing, setEditing] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const disconnect = useMutation({
    mutationFn: () => client.productSpec.disconnect(project.id),
    onSuccess: (v) => {
      qc.setQueryData(['spec-binding', project.id], v)
      setConfirming(false)
    },
  })
  if (view.isLoading) return <Skeleton lines={3} />
  if (view.error || !view.data)
    return (
      <Banner tone="danger" title="The spec could not be loaded">
        {view.error ? errorText(view.error) : 'Not found'}
      </Banner>
    )
  const v = view.data
  if (!v.connected)
    return v.canManage && !project.archivedAt ? (
      <section className="resource-section" aria-label="Product Spec">
        <p className="resource-meta">Connect a folder in GitLab to read this project’s spec here. Alice only reads it and never writes to GitLab.</p>
        <ConnectForm project={project} view={v} />
      </section>
    ) : (
      <EmptyState title="No Product Spec connected" icon={FileText} headingLevel={2}>
        The workspace owner can connect a GitLab folder.
      </EmptyState>
    )
  if (!v.canRead || !v.binding)
    return (
      <EmptyState title="You can’t read this spec" icon={Lock} headingLevel={2}>
        This project has a Product Spec. Ask the workspace owner to add you as a reader.
      </EmptyState>
    )
  const b = v.binding
  return (
    <section className="resource-section" aria-label="Product Spec">
      {v.canManage && (
        <div className="resource-actions">
          <span className="resource-meta">
            Readers: {b.readers.length ? b.readers.map((r) => <ActorBadge key={r.id} actor={r} />) : 'only you'}
          </span>
          {!editing && <Button onClick={() => setEditing(true)}>Edit connection</Button>}
          <Button variant="ghost" onClick={() => setConfirming(true)}>
            Disconnect
          </Button>
        </div>
      )}
      {editing ? <ConnectForm project={project} view={v} onDone={() => setEditing(false)} /> : <SpecReader key={`${b.gitlabProject}|${b.specPath}|${b.defaultBranch}`} project={project} binding={b} />}
      {isDesktop && <LocalCheckout project={project} />}
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Disconnect the Product Spec?"
        confirmLabel="Disconnect"
        destructive
        busy={disconnect.isPending}
        onConfirm={() => disconnect.mutate()}
        error={disconnect.error ? errorText(disconnect.error) : undefined}
      >
        Readers will no longer see the spec in Alice. Nothing changes on GitLab.
      </ConfirmDialog>
    </section>
  )
}
