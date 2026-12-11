import { useState, type FormEvent } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Plus, Workflow as WorkflowIcon } from 'lucide-react'
import type { Project } from '../../shared/contracts'
import { client } from '../api'
import { formatDate } from '../components/ui'
import { errorText } from '../tasks/TaskDetail'
import { Badge, Banner, Button, EmptyState, FieldMessage, ResourceItem, ResourceList, Skeleton, TextField } from '../ui'

/** The Workflows tab of a project: its templates and a way to start a new one. */
export function ProjectWorkflows({ project }: { project: Project }) {
  const qc = useQueryClient()
  const navigate = useNavigate()
  const templates = useQuery({ queryKey: ['workflow-templates', project.id], queryFn: () => client.workflowTemplates.list(project.id) })
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const create = useMutation({
    mutationFn: () => client.workflowTemplates.create(project.id, { name }),
    onSuccess: (t) => {
      void qc.invalidateQueries({ queryKey: ['workflow-templates'] })
      navigate(`/projects/${project.id}/workflows/${t.id}`)
    },
  })
  const makeDefault = useMutation({
    mutationFn: (templateId: string) => client.workflowTemplates.setDefault(project.id, templateId),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['workflow-templates'] })
      void qc.invalidateQueries({ queryKey: ['projects'] })
    },
  })
  if (templates.isLoading) return <Skeleton lines={3} />
  if (templates.error)
    return (
      <Banner tone="danger" title="Workflow templates could not be loaded" action={<Button size="sm" onClick={() => void templates.refetch()}>Try again</Button>}>
        {errorText(templates.error)}
      </Banner>
    )
  const items = templates.data ?? []
  return (
    <section aria-label={`Workflow templates in ${project.name}`} className="resource-section">
      {!project.archivedAt && !creating && (
        <div className="resource-actions">
          <Button icon={Plus} onClick={() => setCreating(true)}>
            New workflow template
          </Button>
        </div>
      )}
      {creating && (
        <form
          className="resource-panel resource-form"
          aria-label="New workflow template"
          onSubmit={(e: FormEvent) => {
            e.preventDefault()
            create.mutate()
          }}
        >
          <TextField label="Template name" value={name} maxLength={120} required autoFocus onChange={(e) => setName(e.target.value)} />
          {create.error && <FieldMessage tone="error">{errorText(create.error)}</FieldMessage>}
          <div className="resource-actions">
            <Button variant="primary" type="submit" loading={create.isPending}>
              Create and open
            </Button>
            <Button onClick={() => setCreating(false)}>Cancel</Button>
          </div>
        </form>
      )}
      {makeDefault.error && <FieldMessage tone="error">{errorText(makeDefault.error)}</FieldMessage>}
      <p className="resource-meta">New tasks follow the Default unless they choose another workflow; existing tasks keep theirs.</p>
      {items.length === 0 ? (
        <EmptyState title="No workflow templates">A template lists the steps work goes through, who does each one and who approves it.</EmptyState>
      ) : (
        <ResourceList label="Workflow templates" layout="list">
          {items.map((t) => (
            <ResourceItem
              key={t.id}
              icon={WorkflowIcon}
              title={<Link to={`/projects/${project.id}/workflows/${t.id}`}>{t.name}</Link>}
              text={t.description || undefined}
              meta={
                <>
                  {t.isDefault && <Badge tone="info">Default</Badge>}
                  {t.latestVersion ? <Badge tone="success">Version {t.latestVersion.version}</Badge> : <Badge>Not published</Badge>}
                  {t.latestVersion && t.hasUnpublishedChanges && <Badge tone="info">Unpublished changes</Badge>}
                  <span>Updated {formatDate(t.updatedAt)}</span>
                  {t.latestVersion && !t.isDefault && t.canPublish && !project.archivedAt && (
                    <Button size="sm" aria-label={`Make ${t.name} the default workflow`} loading={makeDefault.isPending && makeDefault.variables === t.id} onClick={() => makeDefault.mutate(t.id)}>
                      Make default
                    </Button>
                  )}
                </>
              }
            />
          ))}
        </ResourceList>
      )}
    </section>
  )
}
