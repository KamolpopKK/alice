// Ordered, append-only schema migrations. Never edit a migration that has shipped:
// add a new one at the end instead. Checksums of applied migrations are verified on startup.
export interface Migration {
  version: number
  name: string
  sql: string
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'foundation',
    sql: `
      CREATE TABLE installation (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) STRICT;

      CREATE TABLE workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE actors (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        kind TEXT NOT NULL CHECK (kind IN ('human', 'agent')),
        display_name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deactivated_at TEXT
      ) STRICT;
      CREATE INDEX actors_workspace_kind ON actors(workspace_id, kind);

      CREATE TABLE activity_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        actor_id TEXT REFERENCES actors(id),
        verb TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        data TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX activity_resource ON activity_events(resource_type, resource_id, seq);
      CREATE INDEX activity_actor ON activity_events(actor_id, seq);
      CREATE INDEX activity_created ON activity_events(created_at);

      -- activity เป็น append-only: ห้าม UPDATE เสมอ, DELETE ได้เฉพาะตอน maintenance purge
      CREATE TRIGGER activity_events_no_update BEFORE UPDATE ON activity_events
      BEGIN
        SELECT RAISE(ABORT, 'activity events are append-only');
      END;
      CREATE TRIGGER activity_events_no_delete BEFORE DELETE ON activity_events
      WHEN (SELECT value FROM installation WHERE key = 'maintenance_purge') IS NULL
      BEGIN
        SELECT RAISE(ABORT, 'activity events are append-only');
      END;
    `,
  },
  {
    version: 2,
    name: 'identity',
    sql: `
      ALTER TABLE actors ADD COLUMN is_owner INTEGER NOT NULL DEFAULT 0 CHECK (is_owner IN (0, 1));
      CREATE UNIQUE INDEX actors_single_owner ON actors(workspace_id) WHERE is_owner = 1;

      CREATE TABLE human_credentials (
        actor_id TEXT PRIMARY KEY REFERENCES actors(id),
        username TEXT NOT NULL UNIQUE COLLATE NOCASE,
        password_hash TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        actor_id TEXT NOT NULL REFERENCES actors(id),
        csrf_token TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        revoked_at TEXT
      ) STRICT;
      CREATE INDEX sessions_actor ON sessions(actor_id);

      CREATE TABLE invites (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        token_hash TEXT NOT NULL UNIQUE,
        note TEXT NOT NULL DEFAULT '',
        created_by TEXT NOT NULL REFERENCES actors(id),
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        used_by TEXT REFERENCES actors(id),
        revoked_at TEXT
      ) STRICT;

      CREATE TABLE agent_tokens (
        id TEXT PRIMARY KEY,
        actor_id TEXT NOT NULL REFERENCES actors(id),
        name TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        token_hint TEXT NOT NULL,
        created_by TEXT NOT NULL REFERENCES actors(id),
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT,
        replaced_by TEXT REFERENCES agent_tokens(id)
      ) STRICT;
      CREATE INDEX agent_tokens_actor ON agent_tokens(actor_id);
    `,
  },
  {
    version: 3,
    name: 'projects',
    sql: `
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        system_key TEXT,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        labels TEXT NOT NULL DEFAULT '[]',
        archived_at TEXT,
        created_by TEXT REFERENCES actors(id),
        updated_by TEXT REFERENCES actors(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE UNIQUE INDEX projects_system_key ON projects(workspace_id, system_key) WHERE system_key IS NOT NULL;
      CREATE INDEX projects_listing ON projects(workspace_id, archived_at, name COLLATE NOCASE);

      -- ป้องกันระดับฐานข้อมูล: system project ห้ามเปลี่ยนชื่อ, archive หรือลบ ไม่ว่าผ่านช่องทางใด
      CREATE TRIGGER projects_system_no_delete BEFORE DELETE ON projects
      WHEN OLD.system_key IS NOT NULL
      BEGIN
        SELECT RAISE(ABORT, 'system project cannot be deleted');
      END;
      CREATE TRIGGER projects_system_no_rename_or_archive BEFORE UPDATE ON projects
      WHEN OLD.system_key IS NOT NULL AND (NEW.name IS NOT OLD.name OR NEW.archived_at IS NOT NULL OR NEW.system_key IS NOT OLD.system_key)
      BEGIN
        SELECT RAISE(ABORT, 'system project cannot be renamed or archived');
      END;
    `,
  },
  {
    version: 4,
    name: 'tasks',
    sql: `
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        project_id TEXT NOT NULL REFERENCES projects(id),
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK (status IN ('backlog', 'ready', 'in_progress', 'blocked', 'done', 'canceled')),
        priority TEXT NOT NULL CHECK (priority IN ('none', 'low', 'medium', 'high', 'urgent')),
        priority_rank INTEGER NOT NULL,
        due_at TEXT,
        assignee_id TEXT REFERENCES actors(id),
        labels TEXT NOT NULL DEFAULT '[]',
        completed_at TEXT,
        archived_at TEXT,
        created_by TEXT NOT NULL REFERENCES actors(id),
        updated_by TEXT NOT NULL REFERENCES actors(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX tasks_ws_updated ON tasks(workspace_id, archived_at, updated_at, id);
      CREATE INDEX tasks_ws_status ON tasks(workspace_id, archived_at, status, updated_at, id);
      CREATE INDEX tasks_project ON tasks(project_id, archived_at, status);
      CREATE INDEX tasks_assignee ON tasks(assignee_id, archived_at, status);
      CREATE INDEX tasks_due ON tasks(workspace_id, due_at);
      CREATE INDEX tasks_priority ON tasks(workspace_id, priority_rank, id);
      CREATE INDEX tasks_created ON tasks(workspace_id, created_at, id);

      -- label แยกตารางเพื่อให้ filter ด้วย index ได้ (key เป็นตัวพิมพ์เล็ก)
      CREATE TABLE task_labels (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        label_key TEXT NOT NULL,
        PRIMARY KEY (task_id, label_key)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX task_labels_key ON task_labels(label_key, task_id);
    `,
  },
  {
    version: 5,
    name: 'search',
    sql: `
      -- search_docs ให้ rowid คงที่ต่อ resource เพื่อ update/delete แถว FTS ได้ตรงตัว
      CREATE TABLE search_docs (
        rowid INTEGER PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('task', 'document', 'comment')),
        resource_id TEXT NOT NULL,
        task_id TEXT,
        display_title TEXT NOT NULL,
        archived INTEGER NOT NULL DEFAULT 0,
        UNIQUE (kind, resource_id)
      ) STRICT;
      CREATE INDEX search_docs_task ON search_docs(task_id);
      CREATE INDEX search_docs_kind ON search_docs(kind, archived);

      -- trigram tokenizer: ค้นหา substring ได้ทุกภาษา รวมถึงภาษาไทยที่ไม่เว้นวรรคระหว่างคำ
      CREATE VIRTUAL TABLE search_index USING fts5(title, body, tokenize = 'trigram remove_diacritics 1');

      -- backfill งานที่มีอยู่ก่อน migration นี้
      INSERT INTO search_docs (kind, resource_id, task_id, display_title, archived)
        SELECT 'task', id, id, title, archived_at IS NOT NULL FROM tasks;
      INSERT INTO search_index (rowid, title, body)
        SELECT d.rowid, t.title, t.description FROM search_docs d JOIN tasks t ON t.id = d.resource_id WHERE d.kind = 'task';
    `,
  },
  {
    version: 6,
    name: 'documents',
    sql: `
      CREATE TABLE documents (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        title TEXT NOT NULL,
        body TEXT NOT NULL DEFAULT '',
        source_url TEXT,
        revision INTEGER NOT NULL,
        archived_at TEXT,
        created_by TEXT NOT NULL REFERENCES actors(id),
        updated_by TEXT NOT NULL REFERENCES actors(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK (length(trim(body)) > 0 OR source_url IS NOT NULL)
      ) STRICT;
      CREATE INDEX documents_listing ON documents(workspace_id, archived_at, updated_at, id);

      -- revision เก็บ snapshot เต็ม และแก้ไม่ได้ (ลบได้เฉพาะตอน maintenance purge)
      CREATE TABLE document_revisions (
        id TEXT PRIMARY KEY,
        document_id TEXT NOT NULL REFERENCES documents(id),
        number INTEGER NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        source_url TEXT,
        restored_from INTEGER,
        created_by TEXT NOT NULL REFERENCES actors(id),
        created_at TEXT NOT NULL,
        UNIQUE (document_id, number)
      ) STRICT;
      CREATE TRIGGER document_revisions_no_update BEFORE UPDATE ON document_revisions
      BEGIN
        SELECT RAISE(ABORT, 'document revisions are immutable');
      END;
      CREATE TRIGGER document_revisions_no_delete BEFORE DELETE ON document_revisions
      WHEN (SELECT value FROM installation WHERE key = 'maintenance_purge') IS NULL
      BEGIN
        SELECT RAISE(ABORT, 'document revisions are immutable');
      END;

      CREATE TABLE task_documents (
        task_id TEXT NOT NULL REFERENCES tasks(id),
        document_id TEXT NOT NULL REFERENCES documents(id),
        created_by TEXT NOT NULL REFERENCES actors(id),
        created_at TEXT NOT NULL,
        PRIMARY KEY (task_id, document_id)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX task_documents_doc ON task_documents(document_id);

      CREATE TABLE project_documents (
        project_id TEXT NOT NULL REFERENCES projects(id),
        document_id TEXT NOT NULL REFERENCES documents(id),
        created_by TEXT NOT NULL REFERENCES actors(id),
        created_at TEXT NOT NULL,
        PRIMARY KEY (project_id, document_id)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX project_documents_doc ON project_documents(document_id);
    `,
  },
  {
    version: 7,
    name: 'comments',
    sql: `
      CREATE TABLE comments (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        task_id TEXT NOT NULL REFERENCES tasks(id),
        actor_id TEXT NOT NULL REFERENCES actors(id),
        kind TEXT NOT NULL CHECK (kind IN ('comment', 'completion_summary')),
        body TEXT NOT NULL,
        created_at TEXT NOT NULL,
        archived_at TEXT
      ) STRICT;
      CREATE INDEX comments_task ON comments(task_id, created_at, id);

      -- comment แก้เนื้อหาไม่ได้ (archive/purge สงวนไว้สำหรับอนาคต)
      CREATE TRIGGER comments_immutable BEFORE UPDATE OF task_id, actor_id, kind, body, created_at ON comments
      BEGIN
        SELECT RAISE(ABORT, 'comments are immutable');
      END;
    `,
  },
  {
    version: 8,
    name: 'task_relationships',
    sql: `
      ALTER TABLE tasks ADD COLUMN parent_id TEXT REFERENCES tasks(id);
      CREATE INDEX tasks_parent ON tasks(parent_id);

      -- task_id ถูก block โดย blocker_id
      CREATE TABLE task_blockers (
        task_id TEXT NOT NULL REFERENCES tasks(id),
        blocker_id TEXT NOT NULL REFERENCES tasks(id),
        created_by TEXT NOT NULL REFERENCES actors(id),
        created_at TEXT NOT NULL,
        PRIMARY KEY (task_id, blocker_id),
        CHECK (task_id <> blocker_id)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX task_blockers_blocker ON task_blockers(blocker_id, task_id);
    `,
  },
  {
    version: 9,
    name: 'client_api_events_and_idempotency',
    sql: `
      -- invalidation feed ที่ resume ได้ของ Client API: หนึ่งแถวต่อ resource ที่ต้อง refetch
      -- ไม่เก็บข้อมูลจริงของ resource และถูกตัดทิ้งตาม retention window
      CREATE TABLE client_events (
        position INTEGER PRIMARY KEY AUTOINCREMENT,
        activity_id TEXT,
        kind TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        mutation TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX client_events_created ON client_events(created_at);

      -- ผลลัพธ์ของ mutation ที่ส่งมาพร้อม Idempotency-Key ผูกกับ session ของ client
      CREATE TABLE idempotency_records (
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        status INTEGER,
        response TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (scope, key)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX idempotency_created ON idempotency_records(created_at);
    `,
  },
  {
    version: 10,
    name: 'device_authorization_and_client_sessions',
    sql: `
      -- คำขอ login จาก Desktop/CLI: เก็บเฉพาะ hash ของ device secret และ user code
      CREATE TABLE device_authorizations (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        device_secret_hash TEXT NOT NULL UNIQUE,
        user_code_hash TEXT NOT NULL UNIQUE,
        client_kind TEXT NOT NULL CHECK (client_kind IN ('desktop', 'cli')),
        client_name TEXT NOT NULL,
        device_name TEXT NOT NULL,
        client_version TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'exchanged')),
        actor_id TEXT REFERENCES actors(id),
        session_id TEXT,
        poll_interval_s INTEGER NOT NULL,
        last_poll_at TEXT,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        decided_at TEXT
      ) STRICT;
      CREATE INDEX device_authorizations_expires ON device_authorizations(expires_at);

      -- session ของ client native: access สั้น + refresh ที่หมุนทุกครั้ง (เก็บแต่ hash)
      CREATE TABLE client_sessions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        actor_id TEXT NOT NULL REFERENCES actors(id),
        client_kind TEXT NOT NULL CHECK (client_kind IN ('desktop', 'cli')),
        client_name TEXT NOT NULL,
        device_name TEXT NOT NULL,
        client_version TEXT NOT NULL,
        access_hash TEXT UNIQUE,
        access_expires_at TEXT,
        refresh_hash TEXT NOT NULL UNIQUE,
        refresh_expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT NOT NULL,
        last_refreshed_at TEXT,
        revoked_at TEXT,
        revoke_reason TEXT
      ) STRICT;
      CREATE INDEX client_sessions_actor ON client_sessions(actor_id, created_at);

      -- refresh credential ที่ถูกหมุนไปแล้ว: ถ้าถูกใช้ซ้ำ = replay → revoke ทั้ง session
      CREATE TABLE client_refresh_history (
        refresh_hash TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES client_sessions(id),
        rotated_at TEXT NOT NULL
      ) STRICT, WITHOUT ROWID;
    `,
  },
  {
    version: 11,
    name: 'personal_task_pads',
    sql: `
      -- Pad ส่วนตัวของคนหนึ่งคน: ไม่มี activity, ไม่อยู่ใน workspace search
      CREATE TABLE pads (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        owner_id TEXT NOT NULL REFERENCES actors(id),
        name TEXT NOT NULL CHECK (length(name) > 0),
        default_project_id TEXT REFERENCES projects(id),
        default_status TEXT CHECK (default_status IN ('backlog', 'ready', 'in_progress', 'blocked', 'done', 'canceled')),
        default_assignee_id TEXT REFERENCES actors(id),
        pinned_at TEXT,
        archived_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX pads_owner ON pads(owner_id, archived_at, updated_at);

      -- block เรียงแบบ tree: order_key เรียงในกลุ่มพี่น้องที่มี parent เดียวกัน
      CREATE TABLE pad_blocks (
        id TEXT PRIMARY KEY,
        pad_id TEXT NOT NULL REFERENCES pads(id),
        type TEXT NOT NULL CHECK (type IN ('task', 'text', 'heading')),
        parent_id TEXT REFERENCES pad_blocks(id),
        order_key TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '[]',
        task_id TEXT UNIQUE REFERENCES tasks(id),
        collapsed INTEGER NOT NULL DEFAULT 0,
        previous_status TEXT,
        revision INTEGER NOT NULL DEFAULT 1,
        last_mutation_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        CHECK ((type = 'task') = (task_id IS NOT NULL)),
        CHECK (parent_id IS NULL OR parent_id <> id)
      ) STRICT;
      CREATE INDEX pad_blocks_siblings ON pad_blocks(pad_id, parent_id, order_key);
      CREATE INDEX pad_blocks_parent ON pad_blocks(parent_id);

      -- ผลลัพธ์ของ mutation ที่ client ส่ง mutationId มา: retry แล้วได้ผลเดิม ไม่สร้างซ้ำ
      CREATE TABLE pad_mutations (
        owner_id TEXT NOT NULL REFERENCES actors(id),
        mutation_id TEXT NOT NULL,
        request_hash TEXT NOT NULL,
        response TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (owner_id, mutation_id)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX pad_mutations_created ON pad_mutations(created_at);

      -- index ค้นหาส่วนตัว แยกจาก search_index ของ workspace โดยสิ้นเชิง
      CREATE TABLE pad_search_docs (
        rowid INTEGER PRIMARY KEY,
        owner_id TEXT NOT NULL REFERENCES actors(id),
        pad_id TEXT NOT NULL REFERENCES pads(id),
        block_id TEXT REFERENCES pad_blocks(id),
        UNIQUE (pad_id, block_id)
      ) STRICT;
      CREATE INDEX pad_search_docs_owner ON pad_search_docs(owner_id);
      CREATE UNIQUE INDEX pad_search_docs_name ON pad_search_docs(pad_id) WHERE block_id IS NULL;
      CREATE VIRTUAL TABLE pad_search_index USING fts5(body, tokenize = 'trigram remove_diacritics 1');

      -- event ส่วนตัวส่งเฉพาะ session ของ audience และไม่ replay ให้ actor อื่น
      ALTER TABLE client_events ADD COLUMN audience_id TEXT;
      ALTER TABLE client_events ADD COLUMN origin TEXT;
    `,
  },
  {
    version: 12,
    name: 'local_workspaces',
    sql: `
      -- Local workspaces: capability ที่ daemon ตรวจ เก็บเฉพาะ hash; ตัว secret อยู่ใน OS credential store
      CREATE TABLE local_capabilities (
        id TEXT PRIMARY KEY,
        actor_id TEXT NOT NULL REFERENCES actors(id),
        purpose TEXT NOT NULL CHECK (purpose IN ('owner', 'agent')),
        secret_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT
      ) STRICT;
      CREATE INDEX local_capabilities_actor ON local_capabilities(actor_id);

      -- agent ของเครื่อง (Codex, Claude) ผูกกับ integration id ระดับเครื่องที่คงที่
      CREATE TABLE local_integrations (
        client TEXT PRIMARY KEY CHECK (client IN ('codex', 'claude-code')),
        integration_id TEXT NOT NULL UNIQUE,
        actor_id TEXT NOT NULL UNIQUE REFERENCES actors(id),
        enabled_at TEXT,
        disabled_at TEXT
      ) STRICT;
    `,
  },
  {
    version: 13,
    name: 'saved_views',
    sql: `
      -- มุมมอง Tasks ที่บันทึกไว้ของแต่ละคน: ข้อมูลส่วนตัว ไม่เขียน activity
      CREATE TABLE saved_views (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        owner_id TEXT NOT NULL REFERENCES actors(id),
        name TEXT NOT NULL,
        view TEXT NOT NULL CHECK (view IN ('my-work', 'board', 'list')),
        query TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (owner_id, name)
      ) STRICT;
    `,
  },
  {
    version: 14,
    name: 'project_planning',
    sql: `
      -- วันเริ่มต้น/เป้าหมายของ project (YYYY-MM-DD) สมาชิก (ไม่มีผลต่อสิทธิ์) และ milestone
      ALTER TABLE projects ADD COLUMN start_date TEXT;
      ALTER TABLE projects ADD COLUMN target_date TEXT;
      CREATE TABLE project_members (
        project_id TEXT NOT NULL REFERENCES projects(id),
        actor_id TEXT NOT NULL REFERENCES actors(id),
        added_by TEXT REFERENCES actors(id),
        added_at TEXT NOT NULL,
        PRIMARY KEY (project_id, actor_id)
      ) STRICT;
      CREATE INDEX project_members_actor ON project_members(actor_id);
      CREATE TABLE milestones (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        project_id TEXT NOT NULL REFERENCES projects(id),
        title TEXT NOT NULL,
        due_date TEXT,
        completed_at TEXT,
        created_by TEXT REFERENCES actors(id),
        updated_by TEXT REFERENCES actors(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX milestones_project ON milestones(project_id, due_date);
    `,
  },
  {
    version: 15,
    name: 'approval_requests',
    sql: `
      -- คำขออนุมัติบน task: agent (หรือคน) ถาม แล้วคนเป็นผู้ตัดสิน
      CREATE TABLE approval_requests (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        task_id TEXT NOT NULL REFERENCES tasks(id),
        question TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'canceled')),
        requested_by TEXT REFERENCES actors(id),
        requested_of TEXT REFERENCES actors(id),
        decided_by TEXT REFERENCES actors(id),
        decided_at TEXT,
        note TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX approval_requests_task ON approval_requests(task_id, created_at);
      CREATE INDEX approval_requests_pending ON approval_requests(workspace_id, status, created_at);
    `,
  },
  {
    version: 16,
    name: 'document_knowledge',
    sql: `
      ALTER TABLE documents ADD COLUMN knowledge_status TEXT NOT NULL DEFAULT 'unreviewed'
        CHECK (knowledge_status IN ('unreviewed', 'draft', 'current', 'superseded'));
      ALTER TABLE documents ADD COLUMN owner_id TEXT REFERENCES actors(id);
      ALTER TABLE documents ADD COLUMN reviewed_at TEXT;
      ALTER TABLE documents ADD COLUMN reviewed_by TEXT REFERENCES actors(id);
      ALTER TABLE documents ADD COLUMN reviewed_revision INTEGER;
      CREATE INDEX documents_knowledge_status ON documents(workspace_id, archived_at, knowledge_status, updated_at, id);
      CREATE INDEX documents_owner ON documents(owner_id, archived_at, updated_at, id);

      CREATE TABLE document_tags (
        document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        tag_key TEXT NOT NULL,
        tag_text TEXT NOT NULL,
        PRIMARY KEY (document_id, tag_key),
        CHECK (length(tag_text) BETWEEN 1 AND 40)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX document_tags_key ON document_tags(tag_key, document_id);

      CREATE TABLE document_keywords (
        document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        keyword_key TEXT NOT NULL,
        keyword_text TEXT NOT NULL,
        PRIMARY KEY (document_id, keyword_key),
        CHECK (length(keyword_text) BETWEEN 1 AND 100)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX document_keywords_key ON document_keywords(keyword_key, document_id);

      CREATE TABLE document_relations (
        source_document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        target_document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        relation_type TEXT NOT NULL CHECK (relation_type IN ('references', 'related', 'supersedes')),
        created_by TEXT NOT NULL REFERENCES actors(id),
        created_at TEXT NOT NULL,
        PRIMARY KEY (source_document_id, target_document_id, relation_type),
        CHECK (source_document_id <> target_document_id),
        CHECK (relation_type <> 'related' OR source_document_id < target_document_id)
      ) STRICT, WITHOUT ROWID;
      CREATE INDEX document_relations_target ON document_relations(target_document_id, relation_type, source_document_id);

      CREATE TRIGGER documents_review_insert_guard BEFORE INSERT ON documents
      WHEN
        ((NEW.reviewed_at IS NULL) <> (NEW.reviewed_by IS NULL)) OR
        ((NEW.reviewed_at IS NULL) <> (NEW.reviewed_revision IS NULL)) OR
        (NEW.reviewed_revision IS NOT NULL AND NEW.reviewed_revision < 1) OR
        (NEW.knowledge_status = 'current' AND
          (NEW.reviewed_at IS NULL OR NEW.reviewed_by IS NULL OR NEW.reviewed_revision <> NEW.revision))
      BEGIN
        SELECT RAISE(ABORT, 'invalid document review state');
      END;

      CREATE TRIGGER documents_review_update_guard BEFORE UPDATE ON documents
      WHEN
        ((NEW.reviewed_at IS NULL) <> (NEW.reviewed_by IS NULL)) OR
        ((NEW.reviewed_at IS NULL) <> (NEW.reviewed_revision IS NULL)) OR
        (NEW.reviewed_revision IS NOT NULL AND NEW.reviewed_revision < 1) OR
        (NEW.knowledge_status = 'current' AND
          (NEW.reviewed_at IS NULL OR NEW.reviewed_by IS NULL OR NEW.reviewed_revision <> NEW.revision))
      BEGIN
        SELECT RAISE(ABORT, 'invalid document review state');
      END;
    `,
  },
  {
    version: 17,
    name: 'document_knowledge_search',
    sql: `
      DROP TABLE search_index;
      CREATE VIRTUAL TABLE search_index USING fts5(title, keywords, tags, body, source, tokenize = 'trigram remove_diacritics 1');

      INSERT INTO search_index (rowid, title, keywords, tags, body, source)
      SELECT sd.rowid,
        CASE sd.kind WHEN 'task' THEN t.title WHEN 'document' THEN d.title ELSE '' END,
        CASE sd.kind WHEN 'document' THEN COALESCE((SELECT group_concat(keyword_text, ' ') FROM document_keywords WHERE document_id = d.id), '') ELSE '' END,
        CASE sd.kind WHEN 'document' THEN COALESCE((SELECT group_concat(tag_text, ' ') FROM document_tags WHERE document_id = d.id), '') ELSE '' END,
        CASE sd.kind WHEN 'task' THEN t.description WHEN 'document' THEN d.body WHEN 'comment' THEN c.body ELSE '' END,
        CASE sd.kind WHEN 'document' THEN COALESCE(d.source_url, '') ELSE '' END
      FROM search_docs sd
      LEFT JOIN tasks t ON sd.kind = 'task' AND t.id = sd.resource_id
      LEFT JOIN documents d ON sd.kind = 'document' AND d.id = sd.resource_id
      LEFT JOIN comments c ON sd.kind = 'comment' AND c.id = sd.resource_id;
    `,
  },
  {
    version: 18,
    name: 'knowledge_topics',
    sql: `
      CREATE TABLE knowledge_topics (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 200),
        name_key TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '' CHECK(length(description) <= 2000),
        revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1),
        archived_at TEXT,
        created_by TEXT NOT NULL REFERENCES actors(id),
        updated_by TEXT NOT NULL REFERENCES actors(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX knowledge_topics_listing ON knowledge_topics(workspace_id, project_id, archived_at, name_key, id);
      CREATE UNIQUE INDEX knowledge_topics_active_name ON knowledge_topics(project_id, name_key) WHERE archived_at IS NULL;
    `,
  },
  {
    version: 19,
    name: 'knowledge_topic_documents',
    sql: `
      CREATE TABLE knowledge_topic_documents (
        topic_id TEXT NOT NULL REFERENCES knowledge_topics(id) ON DELETE CASCADE,
        document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        order_key TEXT NOT NULL,
        created_by TEXT NOT NULL REFERENCES actors(id),
        updated_by TEXT NOT NULL REFERENCES actors(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (topic_id, document_id)
      ) STRICT;
      CREATE INDEX knowledge_topic_documents_order ON knowledge_topic_documents(topic_id, order_key, document_id);
      CREATE INDEX knowledge_topic_documents_reverse ON knowledge_topic_documents(document_id, topic_id);
    `,
  },
  {
    version: 20,
    name: 'document_inline_link_projection',
    sql: `
      CREATE TABLE document_inline_links (
        source_document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        target_document_id TEXT NOT NULL,
        PRIMARY KEY (source_document_id, target_document_id)
      ) STRICT;
      CREATE INDEX document_inline_links_backlinks ON document_inline_links(target_document_id, source_document_id);
      CREATE TABLE document_link_index_state (
        source_document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
        content_revision INTEGER NOT NULL CHECK(content_revision >= 1),
        parser_version INTEGER NOT NULL CHECK(parser_version >= 1)
      ) STRICT;
    `,
  },
  {
    version: 21,
    name: 'email_auth_challenges',
    sql: `
      CREATE TABLE email_auth_challenges (
        token_hash TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        email TEXT NOT NULL,
        email_key TEXT NOT NULL,
        ip_hash TEXT NOT NULL,
        purpose TEXT NOT NULL,
        code_hash TEXT,
        issued_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        verified_at INTEGER,
        consumed_at INTEGER
      ) STRICT;
      CREATE INDEX email_auth_email_window ON email_auth_challenges(workspace_id, email_key, issued_at);
      CREATE INDEX email_auth_ip_window ON email_auth_challenges(workspace_id, ip_hash, issued_at);
      CREATE INDEX email_auth_expiry ON email_auth_challenges(expires_at);
    `,
  },
  {
    version: 22,
    name: 'verified_human_email',
    sql: `
      ALTER TABLE human_credentials ADD COLUMN email TEXT;
      ALTER TABLE human_credentials ADD COLUMN email_key TEXT;
      ALTER TABLE human_credentials ADD COLUMN email_verified_at TEXT;
      CREATE UNIQUE INDEX human_credentials_email ON human_credentials(email_key) WHERE email_key IS NOT NULL;
      ALTER TABLE invites ADD COLUMN email TEXT;
    `,
  },
  {
    version: 23,
    name: 'server_access_requests',
    sql: `
      CREATE TABLE access_requests (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        email TEXT NOT NULL,
        email_key TEXT NOT NULL,
        display_name TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending', 'approved', 'rejected')),
        created_at TEXT NOT NULL,
        decided_by TEXT REFERENCES actors(id),
        decided_at TEXT
      ) STRICT;
      CREATE UNIQUE INDEX access_requests_pending ON access_requests(workspace_id, email_key) WHERE status = 'pending';
      CREATE INDEX access_requests_email ON access_requests(workspace_id, email_key, created_at DESC);
    `,
  },
  {
    version: 24,
    name: 'human_passkeys',
    sql: `
      CREATE TABLE human_passkeys (
        id TEXT PRIMARY KEY,
        actor_id TEXT NOT NULL REFERENCES actors(id),
        user_handle TEXT NOT NULL,
        public_key BLOB NOT NULL,
        counter INTEGER NOT NULL,
        transports TEXT NOT NULL,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT
      ) STRICT;
      CREATE INDEX human_passkeys_actor ON human_passkeys(actor_id);
      CREATE TABLE webauthn_challenges (
        token_hash TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        flow TEXT NOT NULL,
        binding TEXT,
        actor_id TEXT,
        user_handle TEXT,
        challenge TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE INDEX webauthn_challenges_expiry ON webauthn_challenges(expires_at);
    `,
  },
  {
    version: 25,
    name: 'web_session_auth_method',
    sql: `
      ALTER TABLE sessions ADD COLUMN auth_method TEXT NOT NULL DEFAULT 'legacy'
        CHECK(auth_method IN ('legacy', 'email', 'passkey', 'email-passkey'));
    `,
  },
  {
    version: 26,
    name: 'device_session_owner_assurance',
    sql: `
      ALTER TABLE client_sessions ADD COLUMN owner_verified INTEGER NOT NULL DEFAULT 0 CHECK(owner_verified IN (0, 1));
    `,
  },
  {
    version: 27,
    name: 'email_challenge_binding',
    sql: `ALTER TABLE email_auth_challenges ADD COLUMN binding TEXT;`,
  },
  {
    version: 28,
    name: 'owner_recovery',
    sql: `
      CREATE TABLE owner_recovery (
        workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id),
        actor_id TEXT NOT NULL REFERENCES actors(id),
        token_hash TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at TEXT
      ) STRICT;
    `,
  },
  {
    version: 29,
    name: 'owner_trusted_browsers',
    sql: `
      -- browser ที่ Owner ผ่านอีเมล + passkey แล้ว: ครั้งต่อไปใช้ passkey อย่างเดียวได้จนกว่าจะถอน
      CREATE TABLE owner_trusted_browsers (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        actor_id TEXT NOT NULL REFERENCES actors(id),
        token_hash TEXT NOT NULL UNIQUE,
        label TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_used_at TEXT NOT NULL,
        revoked_at TEXT,
        revoke_reason TEXT CHECK(revoke_reason IN ('forgotten', 'revoked', 'owner_recovered', 'email_changed'))
      ) STRICT;
      CREATE INDEX owner_trusted_browsers_actor ON owner_trusted_browsers(actor_id, revoked_at);
      ALTER TABLE sessions ADD COLUMN trusted_browser_id TEXT REFERENCES owner_trusted_browsers(id);
      CREATE INDEX sessions_trusted_browser ON sessions(trusted_browser_id);
    `,
  },
  {
    version: 30,
    name: 'workflow_templates',
    sql: `
      -- template มี draft ที่แก้ได้หนึ่งชุด กับ published version ที่แก้ย้อนหลังไม่ได้ (run จะผูกกับ version)
      CREATE TABLE workflow_templates (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        project_id TEXT NOT NULL REFERENCES projects(id),
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        draft_graph TEXT NOT NULL,
        draft_revision INTEGER NOT NULL,
        created_by TEXT REFERENCES actors(id),
        updated_by TEXT REFERENCES actors(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX workflow_templates_project ON workflow_templates(project_id);
      CREATE TABLE workflow_template_versions (
        id TEXT PRIMARY KEY,
        template_id TEXT NOT NULL REFERENCES workflow_templates(id),
        version INTEGER NOT NULL,
        name TEXT NOT NULL,
        graph TEXT NOT NULL,
        draft_revision INTEGER NOT NULL,
        published_by TEXT REFERENCES actors(id),
        published_at TEXT NOT NULL,
        UNIQUE (template_id, version)
      ) STRICT;
      CREATE TRIGGER workflow_template_versions_immutable BEFORE UPDATE ON workflow_template_versions
      BEGIN
        SELECT RAISE(ABORT, 'published workflow versions are immutable');
      END;
      CREATE TABLE workflow_template_publishers (
        template_id TEXT NOT NULL REFERENCES workflow_templates(id),
        actor_id TEXT NOT NULL REFERENCES actors(id),
        added_by TEXT REFERENCES actors(id),
        added_at TEXT NOT NULL,
        PRIMARY KEY (template_id, actor_id)
      ) STRICT;
    `,
  },
  {
    version: 31,
    name: 'workflow_runs',
    sql: `
      -- run ผูกกับ published version เดียว (pin) และกับ task ของงานหนึ่งชิ้น; task หนึ่งมีได้หนึ่ง run
      CREATE TABLE workflow_runs (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        project_id TEXT NOT NULL REFERENCES projects(id),
        template_id TEXT NOT NULL REFERENCES workflow_templates(id),
        version_id TEXT NOT NULL REFERENCES workflow_template_versions(id),
        task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id),
        status TEXT NOT NULL CHECK(status IN ('active', 'done', 'canceled')),
        current_node_id TEXT,
        created_by TEXT REFERENCES actors(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX workflow_runs_template ON workflow_runs(template_id);
      -- หนึ่งแถวต่อ run + node: task ของขั้นถูกสร้างครั้งเดียว แม้กดซ้ำหรือ retry
      CREATE TABLE workflow_run_steps (
        run_id TEXT NOT NULL REFERENCES workflow_runs(id),
        node_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('locked', 'ready', 'in_progress', 'waiting_for_review', 'done')),
        round INTEGER NOT NULL DEFAULT 0,
        task_id TEXT UNIQUE REFERENCES tasks(id),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (run_id, node_id)
      ) STRICT;
    `,
  },
  {
    version: 32,
    name: 'project_spec_bindings',
    sql: `
      -- Product Spec: project หนึ่งผูก GitLab project + โฟลเดอร์สเปกได้หนึ่งชุด
      -- เก็บแค่ "ชื่อ" credential (token อยู่ใน env ของ server เท่านั้น)
      CREATE TABLE project_spec_bindings (
        project_id TEXT PRIMARY KEY REFERENCES projects(id),
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        gitlab_project TEXT NOT NULL,
        spec_path TEXT NOT NULL,
        default_branch TEXT NOT NULL,
        credential TEXT NOT NULL,
        updated_by TEXT REFERENCES actors(id),
        updated_at TEXT NOT NULL
      ) STRICT;
      -- คนอ่านที่ owner อนุญาต (owner อ่านได้เสมอ)
      CREATE TABLE project_spec_readers (
        project_id TEXT NOT NULL REFERENCES project_spec_bindings(project_id),
        actor_id TEXT NOT NULL REFERENCES actors(id),
        PRIMARY KEY (project_id, actor_id)
      ) STRICT;
    `,
  },
  {
    version: 33,
    name: 'workflow_run_spec_snapshots',
    sql: `
      -- หลักฐานว่ารีวิวสเปก revision ไหน: MR + base/head commit + path และ fingerprint ก่อน/หลัง
      -- ไม่เก็บเนื้อหาสเปก (ต้นฉบับอยู่ใน Git); head เดิมของ MR เดิมบันทึกครั้งเดียว
      CREATE TABLE workflow_run_spec_snapshots (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        run_id TEXT NOT NULL REFERENCES workflow_runs(id),
        mr_iid INTEGER NOT NULL,
        mr_title TEXT NOT NULL,
        mr_url TEXT NOT NULL,
        mr_draft INTEGER NOT NULL,
        mr_state TEXT NOT NULL,
        source_branch TEXT NOT NULL,
        target_branch TEXT NOT NULL,
        base_sha TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        files TEXT NOT NULL,
        created_by TEXT REFERENCES actors(id),
        created_at TEXT NOT NULL,
        UNIQUE (run_id, mr_iid, head_sha)
      ) STRICT;
      CREATE INDEX workflow_run_spec_snapshots_run ON workflow_run_spec_snapshots(run_id, created_at);
    `,
  },
  {
    version: 34,
    name: 'workflow_step_decisions',
    sql: `
      -- การตัดสินของผู้อนุมัติต่อหนึ่งขั้นหนึ่งรอบ: บันทึกครั้งเดียว (กดซ้ำไม่เปิด task ซ้ำ) และเก็บเป็นประวัติตลอด
      -- snapshot_id/head_sha คือ revision ของสเปกที่ผู้อนุมัติเห็นและ server ตรวจกับ GitLab แล้ว
      CREATE TABLE workflow_step_decisions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        run_id TEXT NOT NULL REFERENCES workflow_runs(id),
        node_id TEXT NOT NULL,
        round INTEGER NOT NULL,
        decision TEXT NOT NULL CHECK(decision IN ('approved', 'changes_requested')),
        snapshot_id TEXT REFERENCES workflow_run_spec_snapshots(id),
        head_sha TEXT,
        note TEXT,
        decided_by TEXT NOT NULL REFERENCES actors(id),
        decided_at TEXT NOT NULL,
        UNIQUE (run_id, node_id, round)
      ) STRICT;
    `,
  },
  {
    version: 35,
    name: 'workflow_verify_and_delivery',
    sql: `
      -- หลักฐานของการตัดสิน: commit โค้ดที่ GitLab ยืนยัน และเหตุผลเมื่ออ้างสเปกเดิม (bugfix/refactor)
      ALTER TABLE workflow_step_decisions ADD COLUMN evidence_commit_sha TEXT;
      ALTER TABLE workflow_step_decisions ADD COLUMN spec_unchanged_reason TEXT;
      -- การส่งมอบแยกจากการจบ run: Merged ตรวจจาก GitLab, Live คนยืนยัน
      ALTER TABLE workflow_runs ADD COLUMN merged_mr_iid INTEGER;
      ALTER TABLE workflow_runs ADD COLUMN merge_commit_sha TEXT;
      ALTER TABLE workflow_runs ADD COLUMN merged_at TEXT;
      ALTER TABLE workflow_runs ADD COLUMN merged_by TEXT REFERENCES actors(id);
      ALTER TABLE workflow_runs ADD COLUMN live_at TEXT;
      ALTER TABLE workflow_runs ADD COLUMN live_note TEXT;
      ALTER TABLE workflow_runs ADD COLUMN live_by TEXT REFERENCES actors(id);
    `,
  },
  {
    version: 36,
    name: 'workflow_run_spec_gated',
    sql: `
      -- run ที่เคยอยู่ใต้ด่านสเปกต้องผ่านด่านต่อไป แม้ owner จะตัด Product Spec ออกจากโปรเจกต์ภายหลัง
      ALTER TABLE workflow_runs ADD COLUMN spec_gated INTEGER NOT NULL DEFAULT 0;
      UPDATE workflow_runs SET spec_gated = 1
       WHERE project_id IN (SELECT project_id FROM project_spec_bindings)
          OR id IN (SELECT run_id FROM workflow_run_spec_snapshots)
          OR id IN (SELECT run_id FROM workflow_step_decisions WHERE head_sha IS NOT NULL OR spec_unchanged_reason IS NOT NULL);
    `,
  },
  {
    version: 37,
    name: 'workflow_single_task',
    sql: `
      -- ทุกโปรเจกต์มี Default workflow และทุก task ผูก published version ตอนสร้าง (เปลี่ยนไม่ได้)
      -- run เดินบน task เดียว: last_assignee_id จำคนที่ถือขั้นล่าสุดไว้ส่งงานคืน
      -- ค่าเดิมถูกเติมตอน boot (ensureWorkflowDefaults) เพราะต้องสร้าง id ตามรูปแบบของ newId
      ALTER TABLE projects ADD COLUMN default_workflow_template_id TEXT REFERENCES workflow_templates(id);
      ALTER TABLE tasks ADD COLUMN workflow_version_id TEXT REFERENCES workflow_template_versions(id);
      ALTER TABLE workflow_run_steps ADD COLUMN last_assignee_id TEXT REFERENCES actors(id);
      CREATE INDEX tasks_workflow_version ON tasks(workflow_version_id);
    `,
  },
]

export const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version
