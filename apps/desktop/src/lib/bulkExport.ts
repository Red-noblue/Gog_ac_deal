export type BulkExportPrefs = {
  /** File name label used in `gemini-public-links.<label>.<timestamp>.json` */
  fileLabel: string;
  /** Optional parts */
  includeNotes: boolean;
  includeTags: boolean;
  includeFavorite: boolean;
  includeBodyText: boolean;
  includeBodyJson: boolean;
  includeBodyMeta: boolean;
  includeDigestText: boolean;
  includeDigestMeta: boolean;
  includeLibraryInfo: boolean;
};

const KEY = "zys_bulk_export_prefs_v2";

export function loadBulkExportPrefs(): BulkExportPrefs {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) throw new Error("missing");
    const v = JSON.parse(raw) as Partial<BulkExportPrefs>;
    return {
      fileLabel: typeof v.fileLabel === "string" ? v.fileLabel : "bulk",
      includeNotes: typeof v.includeNotes === "boolean" ? v.includeNotes : true,
      includeTags: typeof v.includeTags === "boolean" ? v.includeTags : true,
      includeFavorite: typeof v.includeFavorite === "boolean" ? v.includeFavorite : true,
      includeBodyText: typeof v.includeBodyText === "boolean" ? v.includeBodyText : false,
      includeBodyJson: typeof v.includeBodyJson === "boolean" ? v.includeBodyJson : false,
      includeBodyMeta: typeof v.includeBodyMeta === "boolean" ? v.includeBodyMeta : false,
      includeDigestText: typeof v.includeDigestText === "boolean" ? v.includeDigestText : false,
      includeDigestMeta: typeof v.includeDigestMeta === "boolean" ? v.includeDigestMeta : false,
      includeLibraryInfo: typeof v.includeLibraryInfo === "boolean" ? v.includeLibraryInfo : true,
    };
  } catch {
    return {
      fileLabel: "bulk",
      includeNotes: true,
      includeTags: true,
      includeFavorite: true,
      includeBodyText: false,
      includeBodyJson: false,
      includeBodyMeta: false,
      includeDigestText: false,
      includeDigestMeta: false,
      includeLibraryInfo: true,
    };
  }
}

export function saveBulkExportPrefs(p: BulkExportPrefs) {
  try {
    localStorage.setItem(KEY, JSON.stringify(p));
  } catch {
    // ignore
  }
}

export function bulkExportLabelSummary(p: BulkExportPrefs): string {
  const t = (p.fileLabel || "").trim();
  return t ? t : "bulk";
}
