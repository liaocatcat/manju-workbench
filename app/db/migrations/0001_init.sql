-- Manju Workbench schema v1 (2026-12-22, v2 final design §4.3)
-- SQLite 3.35+ (RETURNING supported).  DB is the single source of truth for
-- configuration / overrides / selections / events / jobs.

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'manju',
  schema_version INTEGER NOT NULL DEFAULT 2,
  root_path TEXT NOT NULL,
  profile TEXT NOT NULL DEFAULT 'red',
  content_rating TEXT NOT NULL DEFAULT 'sfw',
  active_branch_id TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  adult_consent_at TEXT,
  adult_consent_version TEXT,
  adult_consent_by TEXT,
  defaults_json TEXT NOT NULL DEFAULT '{}',
  policy_json TEXT NOT NULL DEFAULT '{}',
  legacy_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'draft',
  cover_artifact_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS branches (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  parent_id TEXT,
  base_run_id TEXT,
  config_json TEXT NOT NULL DEFAULT '{}',
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE(project_id, name)
);

CREATE TABLE IF NOT EXISTS episodes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,
  code TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  overrides_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending',
  UNIQUE(project_id, code),
  UNIQUE(project_id, idx)
);

CREATE TABLE IF NOT EXISTS shots (
  id TEXT PRIMARY KEY,
  episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,
  code TEXT NOT NULL,
  spec_json TEXT NOT NULL DEFAULT '{}',
  UNIQUE(episode_id, code),
  UNIQUE(episode_id, idx)
);

CREATE TABLE IF NOT EXISTS segments (
  id TEXT PRIMARY KEY,
  episode_id TEXT NOT NULL REFERENCES episodes(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,
  code TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  shot_id TEXT REFERENCES shots(id),
  part INTEGER NOT NULL DEFAULT 1,
  parts_total INTEGER NOT NULL DEFAULT 1,
  duration_sec REAL NOT NULL DEFAULT 8.0,
  duration_frames INTEGER,
  frames_snapped INTEGER,
  mode TEXT NOT NULL DEFAULT 'ref2va',
  motion TEXT NOT NULL DEFAULT 'dialogue',
  style TEXT,
  content_rating TEXT,
  overrides_json TEXT NOT NULL DEFAULT '[]',
  meta_json TEXT NOT NULL DEFAULT '{}',
  stage_states_json TEXT NOT NULL DEFAULT '{}',
  stale_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'draft',
  selected_prompt_version INTEGER,
  selected_keyframe_id TEXT,
  selected_clip_id TEXT,
  notes TEXT NOT NULL DEFAULT '',
  UNIQUE(episode_id, code),
  UNIQUE(episode_id, idx)
);

CREATE TABLE IF NOT EXISTS overrides (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  branch_id TEXT,
  scope TEXT NOT NULL,
  ep INTEGER,
  ep_from INTEGER,
  ep_to INTEGER,
  seg INTEGER,
  from_seg INTEGER,
  patch_json TEXT NOT NULL,
  seq INTEGER NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS selections (
  branch_id TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  version_id TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(branch_id, target_type, target_id, role)
);

CREATE TABLE IF NOT EXISTS plan_snapshots (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  branch_id TEXT,
  revision INTEGER,
  scope_json TEXT NOT NULL,
  plan_hash TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  registry_fingerprint TEXT,
  rules_version TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS assets (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  locked INTEGER NOT NULL DEFAULT 0,
  meta_json TEXT NOT NULL DEFAULT '{}',
  selected_version_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, kind, name)
);

CREATE TABLE IF NOT EXISTS asset_versions (
  id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  recipe_id TEXT,
  engine TEXT,
  combo_hash TEXT,
  role TEXT NOT NULL DEFAULT '',
  ward TEXT NOT NULL DEFAULT '',
  lang TEXT NOT NULL DEFAULT '',
  params_json TEXT NOT NULL DEFAULT '{}',
  prompt_text TEXT,
  image_path TEXT,
  sha256 TEXT,
  status TEXT NOT NULL DEFAULT 'candidate',
  seed INTEGER,
  approved_by TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(asset_id, version)
);

CREATE TABLE IF NOT EXISTS prompt_versions (
  id TEXT PRIMARY KEY,
  segment_id TEXT NOT NULL REFERENCES segments(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  format TEXT NOT NULL,
  dialect TEXT NOT NULL DEFAULT 'zh',
  template_id TEXT,
  prompt_text TEXT NOT NULL,
  prompt_hash TEXT NOT NULL,
  compiler TEXT,
  deps_json TEXT NOT NULL DEFAULT '{}',
  rules_version TEXT,
  lint_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  UNIQUE(segment_id, version)
);

CREATE TABLE IF NOT EXISTS keyframes (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  shot_id TEXT REFERENCES shots(id),
  segment_id TEXT REFERENCES segments(id) ON DELETE SET NULL,
  role TEXT NOT NULL DEFAULT 'first',
  idx INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1,
  ward TEXT NOT NULL DEFAULT '',
  recipe_id TEXT,
  combo_hash TEXT,
  engine TEXT,
  params_json TEXT NOT NULL DEFAULT '{}',
  prompt_text TEXT,
  source_refs_json TEXT NOT NULL DEFAULT '[]',
  base_role TEXT,
  image_path TEXT,
  sha256 TEXT,
  status TEXT NOT NULL DEFAULT 'candidate',
  seed INTEGER,
  created_at TEXT NOT NULL,
  UNIQUE(shot_id, role, version)
);

CREATE TABLE IF NOT EXISTS keyframe_links (
  keyframe_id TEXT NOT NULL REFERENCES keyframes(id) ON DELETE CASCADE,
  segment_id TEXT NOT NULL REFERENCES segments(id) ON DELETE CASCADE,
  ord INTEGER NOT NULL DEFAULT 0,
  role TEXT NOT NULL DEFAULT 'first',
  PRIMARY KEY(keyframe_id, segment_id, role)
);

CREATE TABLE IF NOT EXISTS clips (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  segment_id TEXT REFERENCES segments(id) ON DELETE CASCADE,
  branch_id TEXT,
  kind TEXT NOT NULL DEFAULT 'single',
  version INTEGER NOT NULL DEFAULT 1,
  recipe_id TEXT,
  combo_hash TEXT,
  plan_hash TEXT,
  stage_plan_hash TEXT,
  mode TEXT,
  params_json TEXT NOT NULL DEFAULT '{}',
  video_path TEXT,
  sha256 TEXT,
  duration_sec REAL,
  frames INTEGER,
  fps INTEGER,
  width INTEGER,
  height INTEGER,
  prompt_hash TEXT,
  keyframe_sha TEXT,
  asset_sha TEXT,
  refs_json TEXT NOT NULL DEFAULT '[]',
  deps_json TEXT NOT NULL DEFAULT '{}',
  run_id TEXT,
  job_id TEXT,
  seed INTEGER,
  status TEXT NOT NULL DEFAULT 'candidate',
  qc_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS clip_segments (
  clip_id TEXT NOT NULL REFERENCES clips(id) ON DELETE CASCADE,
  segment_id TEXT NOT NULL REFERENCES segments(id) ON DELETE CASCADE,
  ord INTEGER NOT NULL,
  start_sec REAL NOT NULL,
  end_sec REAL NOT NULL,
  PRIMARY KEY(clip_id, segment_id)
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  branch_id TEXT,
  kind TEXT NOT NULL,
  scope_json TEXT NOT NULL DEFAULT '{}',
  plan_hash TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  triggered_by TEXT NOT NULL DEFAULT 'owner',
  triggered_by_agent TEXT,
  agent_task_id TEXT,
  summary_json TEXT NOT NULL DEFAULT '{}',
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  branch_id TEXT,
  stage TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  engine TEXT,
  recipe_id TEXT,
  combo_hash TEXT,
  params_json TEXT NOT NULL DEFAULT '{}',
  idempotency_key TEXT,
  priority INTEGER NOT NULL DEFAULT 50,
  status TEXT NOT NULL DEFAULT 'queued',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 2,
  lease_owner TEXT,
  lease_expires_at TEXT,
  heartbeat_at TEXT,
  comfy_prompt_id TEXT,
  progress_json TEXT NOT NULL DEFAULT '{}',
  retry_of TEXT,
  cancel_requested_at TEXT,
  error_code TEXT,
  error_message TEXT,
  logs_path TEXT,
  result_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_job_idem ON jobs(idempotency_key)
  WHERE idempotency_key IS NOT NULL AND status IN ('queued','submitting','running','succeeded');
CREATE INDEX IF NOT EXISTS ix_jobs_claim ON jobs(status, priority DESC, created_at);
CREATE INDEX IF NOT EXISTS ix_jobs_project ON jobs(project_id, stage, status);

CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  job_id TEXT,
  run_id TEXT,
  kind TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL,
  sha256 TEXT,
  size_bytes INTEGER,
  mime TEXT,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS gate_results (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  target_version_id TEXT,
  subject_hash TEXT,
  group_name TEXT,
  rule_id TEXT,
  gate TEXT NOT NULL,
  status TEXT NOT NULL,
  level TEXT,
  source TEXT,
  mode TEXT,
  stage TEXT,
  errors_json TEXT NOT NULL DEFAULT '[]',
  warns_json TEXT NOT NULL DEFAULT '[]',
  details_json TEXT NOT NULL DEFAULT '{}',
  evidence_json TEXT NOT NULL DEFAULT '{}',
  rules_version TEXT,
  run_id TEXT,
  confirmed_by TEXT,
  confirmed_at TEXT,
  accepted_warnings_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_gate_target ON gate_results(target_type, target_id);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT,
  ts TEXT NOT NULL,
  type TEXT NOT NULL,
  actor TEXT NOT NULL DEFAULT 'owner',
  run_id TEXT,
  job_id TEXT,
  branch_id TEXT,
  target_type TEXT,
  target_id TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS ix_events_proj ON events(project_id, id);

CREATE TABLE IF NOT EXISTS templates (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  builtin INTEGER NOT NULL DEFAULT 0,
  definition_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  installed_from TEXT,
  UNIQUE(id, version)
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  key TEXT PRIMARY KEY,
  request_hash TEXT,
  response_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT,
  title TEXT NOT NULL,
  prompt TEXT NOT NULL,
  context_json TEXT NOT NULL DEFAULT '{}',
  allowed_ops_json TEXT NOT NULL DEFAULT '{}',
  forbidden_json TEXT NOT NULL DEFAULT '[]',
  confirm_required INTEGER NOT NULL DEFAULT 1,
  authorized INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  priority INTEGER NOT NULL DEFAULT 50,
  claimed_by TEXT,
  lease_expires_at TEXT,
  result_json TEXT,
  created_by TEXT NOT NULL DEFAULT 'owner',
  created_at TEXT NOT NULL,
  claimed_at TEXT,
  finished_at TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  episode_id TEXT,
  run_id TEXT,
  files_json TEXT NOT NULL DEFAULT '[]',
  checklist_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

-- useful indexes
CREATE INDEX IF NOT EXISTS ix_overrides_proj ON overrides(project_id, scope, ep, seg, seq);
CREATE INDEX IF NOT EXISTS ix_artifacts_proj ON artifacts(project_id, kind);
CREATE INDEX IF NOT EXISTS ix_prompt_seg ON prompt_versions(segment_id, version);
CREATE INDEX IF NOT EXISTS ix_kf_shot ON keyframes(shot_id, role, version);
CREATE INDEX IF NOT EXISTS ix_clips_seg ON clips(segment_id, branch_id, version);
CREATE INDEX IF NOT EXISTS ix_plan_proj ON plan_snapshots(project_id, plan_hash);
