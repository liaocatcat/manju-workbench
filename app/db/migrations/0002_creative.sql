-- Manju Workbench schema v2: creative workspace documents (2026-12-23)
-- 无限画布 / 视频剪辑台 / 字幕台 的持久化文档。
-- 一个 (project_id, kind, scope) 一行；doc_json 保存完整文档，version 用于乐观并发。

CREATE TABLE IF NOT EXISTS creative_docs (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'project',
  doc_json TEXT NOT NULL DEFAULT '{}',
  version INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, kind, scope)
);

CREATE INDEX IF NOT EXISTS ix_creative_docs_proj_kind
  ON creative_docs(project_id, kind);
