export type OpsLogAction = "bulk_open" | "bulk_export" | "bulk_copy_to_library";

export type OpsLogEntry = {
  ts: string; // ISO time
  action: OpsLogAction;
  count: number;
  /** Human-readable target (e.g. browser summary / library name). */
  target?: string;
  /** For exports: file name. */
  fileName?: string;
  /** For copy/import: library id/name. */
  libraryId?: string;
  libraryName?: string;
  ok: boolean;
  error?: string;
};

const OPS_LOG_KEY = "zys_ops_log_v1";
const OPS_LOG_MAX = 200;

export function readOpsLog(): OpsLogEntry[] {
  try {
    const raw = localStorage.getItem(OPS_LOG_KEY);
    if (!raw) return [];
    const v = JSON.parse(raw);
    if (!Array.isArray(v)) return [];
    return v as OpsLogEntry[];
  } catch {
    return [];
  }
}

export function appendOpsLog(entry: OpsLogEntry) {
  try {
    const prev = readOpsLog();
    const next = [...prev, entry].slice(-OPS_LOG_MAX);
    localStorage.setItem(OPS_LOG_KEY, JSON.stringify(next));
  } catch {
    // ignore
  }
}

