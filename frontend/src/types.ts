export interface ConnectorMeta {
  provider: string;
  id: string;
  display_name: string;
  access_policy: Record<string, string>;
}

export interface DrillHealth {
  ok: boolean;
  boot_id?: string | null;
  env_secret_count?: number;
  egress_policy?: string;
  checkpoint_id?: string | null;
  error?: string;
}

export interface StatusCounts {
  total_runs: number;
  verified: number;
  silent_rot: number;
  corrupt: number;
  quarantined: number;
  box_proofs_uploaded: number;
  meta_muse_runs: number;
}

export interface StatusPayload {
  ok: boolean;
  ctrl_env_secrets: number;
  connectors: ConnectorMeta[];
  drill: DrillHealth;
  drill_busy: boolean;
  drill_queue_depth: number;
  drill_active_archive: string | null;
  upload_max_bytes: number;
  downloadable_samples: string[];
  counts: StatusCounts;
  box_append_only_http: number | null;
  box_append_only_enforced: boolean | null;
  box_append_only_checked_at: string | null;
  scenarios: Array<{ key: string; label: string; tag: string }>;
}

export interface TableDiffEntry {
  baseline: number;
  current: number;
  delta: number;
  pct_change: number;
  status: string;
}

export interface StructuralDiff {
  has_baseline: boolean;
  table_diffs: Record<string, TableDiffEntry>;
  missing_tables: string[];
  missing_folders: string[];
  added_folders: string[];
  file_count_baseline: number | null;
  file_count_current: number;
  file_count_pct_change: number;
  critical_regressions: string[];
}

export interface SqliteTableInfo {
  row_count: number;
  columns: string[];
}

export interface SqliteReport {
  path: string;
  ok: boolean;
  integrity_check?: string;
  tables?: Record<string, SqliteTableInfo>;
  total_rows?: number;
  error?: string | null;
}

export interface UnpackedFile {
  path: string;
  size?: number;
  bytes?: number;
  sha256?: string;
  kind?: string;
}

export interface SecurityAlarm {
  code: string;
  detail: string;
}

export interface StepEvent {
  step: string;
  status: string;
  detail: string;
  elapsed_ms?: number;
  at_utc?: string;
  data?: Record<string, unknown>;
}

export interface DrillReset {
  mode?: string;
  checkpoint_id?: string;
  boot_id_before?: string;
  boot_id_after?: string;
  saw_reboot?: boolean;
  restore_wait_ms?: number;
  recovered?: boolean;
}

export interface Snapshot {
  archive_name?: string;
  backup_series?: string;
  file_count?: number;
  folders?: string[];
  tables?: Record<string, number>;
  total_rows?: number;
  sqlite_ok?: boolean;
}

export interface RunRecord {
  run_id: string;
  checked_at_utc: string;
  mode: string;
  backup_series: string;
  archive_name: string;
  archive_bytes: number;
  archive_sha256: string;
  verdict: "VERIFIED" | "SILENT_ROT" | "CORRUPT" | "QUARANTINED" | string;
  reasons: string[];
  structural_diff: StructuralDiff;
  snapshot: Snapshot;
  unpacked_files: UnpackedFile[];
  sqlite_reports: SqliteReport[];
  security_alarms: SecurityAlarm[];
  box_source_file_id: string | null;
  box_proof_json_id: string | null;
  box_proof_md_id: string | null;
  pinecone_baseline_id: string | null;
  pinecone_incident_id: string | null;
  baseline_source: string;
  baseline_updated: boolean;
  agent_source: string | null;
  agent_model: string | null;
  agent_usage: { total_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } };
  agent_latency_ms: number;
  agent_script: string;
  agent_stdout: string;
  agent_stderr: string;
  agent_exit_code: number | null;
  drill_isolation: { egress_policy?: string; connector_grants?: number; env_secret_count?: number };
  drill_reset: DrillReset;
  steps: StepEvent[];
  proof_certificate: Record<string, unknown>;
  proof_markdown: string;
}

export interface SessionBaseline {
  archive_name: string;
  backup_series: string;
  file_count: number;
  folders: string[];
  tables: Record<string, number>;
  total_rows: number;
}
