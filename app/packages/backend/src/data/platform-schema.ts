/**
 * 通用 Agent 平台数据模型（工具补全需求 v1.0 §5）。
 * 所有业务实体使用文本 UUID；连接表也带 tenant_id，查询不得省略租户谓词。
 * 软删除用 archived_at/deleted_at；迁移只 CREATE IF NOT EXISTS，不删除旧数据。
 */
export const PLATFORM_DDL = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'owner',
  preferences TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  archived_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_tenant_name ON users(tenant_id, name);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  name_key TEXT NOT NULL,
  role TEXT NOT NULL,
  department_id TEXT,
  manager_id TEXT,
  prompt TEXT,
  autonomy TEXT NOT NULL DEFAULT 'low',
  status TEXT NOT NULL DEFAULT 'active',
  model_provider_id TEXT,
  model_name TEXT,
  memory_scope TEXT NOT NULL DEFAULT 'agent',
  budget_daily REAL,
  budget_per_run REAL,
  session_id TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_name ON agents(tenant_id, name_key);
CREATE INDEX IF NOT EXISTS idx_agents_tenant ON agents(tenant_id, status, department_id);

CREATE TABLE IF NOT EXISTS departments (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  parent_id TEXT,
  manager_agent_id TEXT,
  created_at TEXT NOT NULL,
  archived_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_departments_tenant ON departments(tenant_id, parent_id);

CREATE TABLE IF NOT EXISTS groups (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'custom',
  created_by TEXT,
  rules TEXT NOT NULL DEFAULT '{}',
  join_policy TEXT NOT NULL DEFAULT 'manager',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_groups_tenant ON groups(tenant_id, archived_at);

CREATE TABLE IF NOT EXISTS group_members (
  tenant_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  joined_at TEXT NOT NULL,
  removed_at TEXT,
  PRIMARY KEY(group_id, agent_id)
);
CREATE INDEX IF NOT EXISTS idx_group_members_agent ON group_members(tenant_id, agent_id, removed_at);

CREATE TABLE IF NOT EXISTS dm_conversations (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  agent_a TEXT NOT NULL,
  agent_b TEXT NOT NULL,
  pair_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_message_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_dm_pair ON dm_conversations(tenant_id, pair_key);
CREATE INDEX IF NOT EXISTS idx_dm_agent_a ON dm_conversations(tenant_id, agent_a, last_message_at);
CREATE INDEX IF NOT EXISTS idx_dm_agent_b ON dm_conversations(tenant_id, agent_b, last_message_at);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  group_id TEXT,
  conversation_id TEXT,
  from_agent_id TEXT,
  from_user_id TEXT,
  to_agent_id TEXT,
  body TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}',
  reply_to TEXT,
  created_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_messages_group ON messages(tenant_id, group_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(tenant_id, conversation_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_messages_to ON messages(tenant_id, to_agent_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_messages_from ON messages(tenant_id, from_agent_id, created_at, id);

CREATE TABLE IF NOT EXISTS message_reads (
  tenant_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  read_at TEXT NOT NULL,
  PRIMARY KEY(message_id, agent_id)
);
CREATE INDEX IF NOT EXISTS idx_message_reads_agent ON message_reads(tenant_id, agent_id, read_at);

CREATE TABLE IF NOT EXISTS goals (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  parent_id TEXT,
  owner_agent_id TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  acceptance TEXT,
  progress REAL NOT NULL DEFAULT 0,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_goals_tenant ON goals(tenant_id, status, owner_agent_id);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'todo',
  priority TEXT NOT NULL DEFAULT 'normal',
  creator_agent_id TEXT,
  assignee_agent_id TEXT,
  goal_id TEXT,
  parent_task_id TEXT,
  due_at TEXT,
  acceptance TEXT,
  result TEXT,
  idempotency_key TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  canceled_at TEXT,
  archived_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_idem ON tasks(tenant_id, creator_agent_id, idempotency_key);
CREATE INDEX IF NOT EXISTS idx_tasks_list ON tasks(tenant_id, status, assignee_agent_id, due_at);
CREATE INDEX IF NOT EXISTS idx_tasks_goal ON tasks(tenant_id, goal_id);

CREATE TABLE IF NOT EXISTS task_dependencies (
  tenant_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  depends_on_task_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(task_id, depends_on_task_id)
);
CREATE INDEX IF NOT EXISTS idx_task_deps_dep ON task_dependencies(tenant_id, depends_on_task_id);

CREATE TABLE IF NOT EXISTS plans (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  goal_id TEXT,
  title TEXT NOT NULL,
  owner_agent_id TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_plans_tenant ON plans(tenant_id, goal_id, status);

CREATE TABLE IF NOT EXISTS plan_steps (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  step_key TEXT NOT NULL,
  title TEXT NOT NULL,
  depends_on TEXT NOT NULL DEFAULT '[]',
  acceptance TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  task_id TEXT,
  result TEXT,
  completed_at TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE(plan_id, step_key)
);
CREATE INDEX IF NOT EXISTS idx_plan_steps_plan ON plan_steps(tenant_id, plan_id, status);

CREATE TABLE IF NOT EXISTS waits (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  agent_id TEXT,
  session_id TEXT NOT NULL,
  run_id TEXT,
  kind TEXT NOT NULL,
  condition_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'waiting',
  timeout_at TEXT,
  resume_token TEXT NOT NULL,
  resume_state TEXT,
  result TEXT,
  idempotency_key TEXT,
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_waits_token ON waits(tenant_id, resume_token);
CREATE UNIQUE INDEX IF NOT EXISTS idx_waits_idem ON waits(tenant_id, session_id, idempotency_key);
CREATE INDEX IF NOT EXISTS idx_waits_due ON waits(status, timeout_at);
CREATE INDEX IF NOT EXISTS idx_waits_event ON waits(tenant_id, kind, status);

CREATE TABLE IF NOT EXISTS heartbeats (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  interval_min INTEGER NOT NULL,
  active_hours TEXT NOT NULL DEFAULT '[]',
  quiet_hours TEXT NOT NULL DEFAULT '[]',
  action TEXT NOT NULL,
  max_runs INTEGER,
  runs INTEGER NOT NULL DEFAULT 0,
  next_run_at TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  budget REAL,
  last_run_at TEXT,
  last_error TEXT,
  claim_holder TEXT,
  claim_token TEXT,
  claim_expires_at TEXT,
  claim_cycle_at TEXT,
  claim_phase TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_heartbeats_due ON heartbeats(enabled, next_run_at);
CREATE INDEX IF NOT EXISTS idx_heartbeats_agent ON heartbeats(tenant_id, agent_id);

CREATE TABLE IF NOT EXISTS swarms (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  parent_agent_id TEXT,
  parent_session_id TEXT,
  goal TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'creating',
  max_agents INTEGER NOT NULL,
  max_depth INTEGER NOT NULL,
  depth INTEGER NOT NULL DEFAULT 0,
  budget REAL,
  used_budget REAL NOT NULL DEFAULT 0,
  result TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_swarms_tenant ON swarms(tenant_id, status, parent_agent_id);

CREATE TABLE IF NOT EXISTS swarm_members (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  swarm_id TEXT NOT NULL,
  agent_id TEXT,
  task_id TEXT,
  session_id TEXT,
  name TEXT NOT NULL,
  role TEXT NOT NULL,
  task TEXT NOT NULL,
  depth INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'pending',
  result TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_swarm_members_swarm ON swarm_members(tenant_id, swarm_id, status);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  agent_id TEXT,
  session_id TEXT,
  run_id TEXT,
  wait_id TEXT,
  action TEXT NOT NULL,
  action_key TEXT NOT NULL,
  action_hash TEXT NOT NULL,
  summary TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  risk TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  requested_at TEXT NOT NULL,
  expires_at TEXT,
  decided_at TEXT,
  decided_by TEXT,
  decision_reason TEXT,
  resume_state TEXT,
  execution_status TEXT NOT NULL DEFAULT 'not_started',
  execution_result TEXT,
  executed_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_approvals_action_key ON approvals(tenant_id, agent_id, action_key);
CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(tenant_id, status, requested_at);
CREATE INDEX IF NOT EXISTS idx_approvals_expiry ON approvals(status, expires_at);

CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  version TEXT NOT NULL DEFAULT '1.0.0',
  scope TEXT NOT NULL DEFAULT 'tenant',
  content TEXT NOT NULL,
  permissions TEXT NOT NULL DEFAULT '[]',
  source TEXT,
  enabled INTEGER NOT NULL DEFAULT 0,
  approved INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_skills_name_version ON skills(tenant_id, name, version);
CREATE INDEX IF NOT EXISTS idx_skills_enabled ON skills(tenant_id, enabled, approved);

CREATE TABLE IF NOT EXISTS agent_skills (
  tenant_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  granted_at TEXT NOT NULL,
  PRIMARY KEY(agent_id, skill_id)
);
CREATE INDEX IF NOT EXISTS idx_agent_skills_skill ON agent_skills(tenant_id, skill_id);

CREATE TABLE IF NOT EXISTS plugins (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  source TEXT NOT NULL,
  manifest TEXT NOT NULL DEFAULT '{}',
  permissions TEXT NOT NULL DEFAULT '[]',
  trusted INTEGER NOT NULL DEFAULT 0,
  approved INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 0,
  install_status TEXT NOT NULL DEFAULT 'pending_approval',
  approval_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_plugins_name_version ON plugins(tenant_id, name, version);

CREATE TABLE IF NOT EXISTS tool_grants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  allowed INTEGER NOT NULL DEFAULT 0,
  approval_required INTEGER,
  rate_limit_per_minute INTEGER,
  conditions TEXT NOT NULL DEFAULT '{}',
  granted_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, agent_id, tool_name)
);
CREATE INDEX IF NOT EXISTS idx_tool_grants_agent ON tool_grants(tenant_id, agent_id, allowed);

CREATE TABLE IF NOT EXISTS settings (
  tenant_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT,
  PRIMARY KEY(tenant_id, key)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  summary TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}',
  risk TEXT NOT NULL DEFAULT 'low',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_log_tenant ON audit_log(tenant_id, created_at, id);
CREATE INDEX IF NOT EXISTS idx_audit_log_entity ON audit_log(tenant_id, entity_type, entity_id);

CREATE TABLE IF NOT EXISTS budget_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  agent_id TEXT,
  run_id TEXT,
  session_id TEXT,
  kind TEXT NOT NULL,
  units REAL NOT NULL DEFAULT 0,
  cost REAL NOT NULL DEFAULT 0,
  detail TEXT NOT NULL DEFAULT '{}',
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_budget_usage_agent_day ON budget_usage(tenant_id, agent_id, at);
CREATE INDEX IF NOT EXISTS idx_budget_usage_run ON budget_usage(tenant_id, run_id);

CREATE TABLE IF NOT EXISTS agent_runs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  input TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT '{}',
  turn INTEGER NOT NULL DEFAULT 0,
  max_turns INTEGER NOT NULL,
  budget REAL,
  used_budget REAL NOT NULL DEFAULT 0,
  idempotency_key TEXT,
  error TEXT,
  result TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_runs_idem ON agent_runs(tenant_id, agent_id, idempotency_key);
CREATE INDEX IF NOT EXISTS idx_agent_runs_status ON agent_runs(tenant_id, status, updated_at);

CREATE TABLE IF NOT EXISTS agent_run_calls (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  turn INTEGER NOT NULL,
  tool_name TEXT NOT NULL,
  args_hash TEXT NOT NULL,
  idempotency_key TEXT,
  status TEXT NOT NULL,
  result TEXT,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_run_calls_idem ON agent_run_calls(run_id, idempotency_key);
CREATE INDEX IF NOT EXISTS idx_run_calls_run ON agent_run_calls(tenant_id, run_id, started_at);

CREATE TABLE IF NOT EXISTS owner_requests (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  agent_id TEXT,
  run_id TEXT,
  wait_id TEXT,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  response TEXT,
  created_at TEXT NOT NULL,
  responded_at TEXT,
  expires_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_owner_requests_status ON owner_requests(tenant_id, status, created_at);

CREATE TABLE IF NOT EXISTS cu_permissions (
  tenant_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  agent_id TEXT NOT NULL DEFAULT '',
  permission TEXT NOT NULL,
  updated_by TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id, session_id, agent_id)
);

CREATE TABLE IF NOT EXISTS cu_stops (
  scope_key TEXT PRIMARY KEY,
  tenant_id TEXT,
  session_id TEXT,
  stopped INTEGER NOT NULL DEFAULT 1,
  reason TEXT,
  updated_by TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS platform_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_platform_events_stream ON platform_events(tenant_id, id);
`;
