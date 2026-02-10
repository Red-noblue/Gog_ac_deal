export type LibraryInfo = {
  id: string;
  name: string;
  path: string;
  createdAt: string;
  lastOpenedAt: string;
};

export type TrashedLibraryInfo = {
  id: string;
  name: string;
  path: string;
  originalPath: string;
  createdAt: string;
  lastOpenedAt: string;
  deletedAt: string;
};

export type AppCapabilities = {
  tantivy: boolean;
  tantivyLindera: boolean;
  fastembed: boolean;
};

export type BootstrapResponse = {
  libraries: LibraryInfo[];
  trash: TrashedLibraryInfo[];
  trashAutoCleanDays: number;
  defaultLibraryId: string | null;
  capabilities: AppCapabilities;
  qdrant: QdrantSettings;
  ai: AiSettings;
  network: NetworkSettings;
  appConfigDir: string;
  appDataDir: string;
};

export type QdrantSettings = {
  mode: string; // "remote" | "local"
  remoteUrl: string;
  apiKey: string;
  localPort: number;
};

export type QdrantStatus = {
  mode: string;
  effectiveUrl: string;
  installed: boolean;
  installedVersion: string;
  running: boolean;
  runningManaged: boolean;
  pid: number | null;
  logPath: string | null;
};

export type QdrantInstallResult = {
  installed: boolean;
  tag: string;
  assetName: string;
  bytes: number;
  sha256: string;
  binPath: string;
  version: string;
};

export type MeiliStatus = {
  effectiveUrl: string;
  installed: boolean;
  installedVersion: string;
  running: boolean;
  runningManaged: boolean;
  pid: number | null;
  logPath: string | null;
};

export type MeiliInstallResult = {
  installed: boolean;
  tag: string;
  assetName: string;
  bytes: number;
  sha256: string;
  binPath: string;
  version: string;
};

export type MeiliIndexResult = {
  libraryId: string;
  indexUid: string;
  docCount: number;
  message: string;
};

export type QdrantSetConfigRequest = {
  mode: string; // "remote" | "local"
  remoteUrl?: string;
  apiKey?: string;
  localPort?: number;
};

export type AiSettings = {
  embedProvider: string; // "bigmodel" | "gemini" | "hash" | "fastembed"
  bigmodelEmbedModel: string;
  geminiEmbedModel: string;
  summarizeAutoTuneEnabled?: boolean;
  summarizeAutoTuneProviderIds?: string[];
  summarizeTuning?: { providerId: string; minIntervalMs: number; updatedAt: string }[];
  summarizeModelOverrides?: { providerId: string; model: string; updatedAt: string }[];
  summarizeProfileOverrides?: { providerId: string; profileId: string; updatedAt: string }[];
};

export type AiStatus = {
  embedProvider: string;
  hasBigmodelKey: boolean;
  hasGeminiKey: boolean;
  secretsPath: string;
};

export type SummarizeProviderInfo = {
  id: string;
  name: string;
  kind: string;
  baseUrl: string;
  model: string;
};

export type AiSecretsRaw = {
  path: string;
  content: string;
};

export type SynonymsScope = "global" | "library";

export type SynonymsReadRequest = {
  scope: SynonymsScope;
  libraryId?: string;
};

export type SynonymsWriteRequest = {
  scope: SynonymsScope;
  libraryId?: string;
  content: string;
};

export type SynonymsReadResult = {
  path: string;
  content: string;
};

export type SummarizeProviderSmokeItem = {
  id: string;
  name: string;
  kind: string;
  baseUrl: string;
  model: string;
  ok: boolean;
  elapsedMs: number;
  errClass: string;
  err: string;
  // Network floor from bound Profile (after applying conservative minimums).
  floorMinIntervalMs: number;
  // Persisted auto-tuned value (0 => none).
  tunedMinIntervalMs: number;
  // Best-effort suggestion to reduce 429/timeout.
  suggestMinIntervalMs: number;
};

export type SummarizeAutotuneItem = {
  providerId: string;
  providerName: string;
  model: string;
  floorMinIntervalMs: number;
  bestMinIntervalMs: number;
  lastElapsedMs: number;
  lastErrClass: string;
  lastErr: string;
  done: boolean;
};

export type SummarizeAutotuneStatus = {
  running: boolean;
  queued: number;
  done: number;
  currentProvider: string;
  message: string;
  startedAt: string;
  finishedAt: string;
  items: SummarizeAutotuneItem[];
};

export type AiSetConfigRequest = {
  embedProvider?: string;
  bigmodelEmbedModel?: string;
  geminiEmbedModel?: string;
  summarizeAutoTuneEnabled?: boolean;
  summarizeAutoTuneProviderIds?: string[];
};

export type NetProfile = {
  id: string;
  name: string;
  mode: string; // "direct" | "system" | "manual"
  proxyUrl: string;
  timeoutMs: number;
  connectTimeoutMs: number;
  retries: number;
  minIntervalMs: number;
  maxConcurrency: number;
};

export type NetBindings = {
  qdrantDownloadProfileId: string;
  qdrantRemoteProfileId: string;
  aiEmbedProfileId: string;
  aiChatProfileId: string;
  aiSummarizeProfileId: string;
  geminiFetchProfileId: string;
  licenseBackendProfileId: string;
};

export type NetworkSettings = {
  profiles: NetProfile[];
  bindings: NetBindings;
};

export type NetTestResult = {
  ok: boolean;
  status: number;
  elapsedMs: number;
  message: string;
  usedProfileId: string;
  usedProfileName: string;
};

export type GeminiFetchJob = {
  libraryId: string;
  rowId: number;
  force?: boolean;
};

export type GeminiFetchStatus = {
  running: boolean;
  queued: number;
  done: number;
  ok: number;
  failed: number;
  skipped: number;
  currentTitle: string;
  currentUrl: string;
  message: string;
  startedAt: string;
  finishedAt: string;
};

export type DigestJob = {
  libraryId: string;
  rowId: number;
  force?: boolean;
};

export type DigestStartOptions = {
  providerIds: string[];
  maxConcurrency: number;
};

export type DigestStatus = {
  running: boolean;
  queued: number;
  done: number;
  ok: number;
  failed: number;
  skipped: number;
  currentTitle: string;
  currentUrl: string;
  message: string;
  startedAt: string;
  finishedAt: string;
};

export type DigestProviderMonitor = {
  providerId: string;
  providerName: string;
  model: string;
  ok: number;
  failed: number;
  retried: number;
  rateLimited: number;
  timeout: number;
  connect: number;
  other: number;
  lastTitle: string;
  lastErrClass: string;
  lastErr: string;
  lastElapsedMs: number;
  minIntervalMs: number;
};

export type DigestMonitorEvent = {
  at: string;
  kind: string; // start|ok|retry|fail|skip
  providerId: string;
  providerName: string;
  title: string;
  attemptNo: number;
  elapsedMs: number;
  errClass: string;
  err: string;
};

export type DigestMonitorSnapshot = {
  providers: DigestProviderMonitor[];
  events: DigestMonitorEvent[];
};

export type AgentMessage = {
  role: string; // "user" | "assistant"
  content: string;
};

export type AgentChatRequest = {
  messages: AgentMessage[];
  libraryIds: string[];
  retrieval: string; // "vector" | "fts" | "hybrid"
  limit: number;
  favoriteOnly: boolean;
  // When true, always return local link list (skip LLM), regardless of query wording.
  forceLocalLinks?: boolean;
  // When true, apply local fuzzy rerank / typo-tolerant fallback.
  fuzzyRerank?: boolean;
  // When true, expand a small local synonym dictionary for FTS retrieval.
  synonymExpand?: boolean;
  // Prefer providerId from `ai_summarize_providers`, e.g. "bigmodel:1" / "cloudflareWorkersAi:1" / "openaiCompat:xxx".
  // Legacy values "bigmodel"/"gemini" are also accepted.
  provider: string;
  model: string;
};

export type AgentChatResponse = {
  answer: string;
  usedProvider: string;
  usedModel: string;
  usedRetrieval: string;
  hits: SearchHit[];
};

export type ImportResult = {
  libraryId: string;
  fileName: string;
  imported: number;
  updated: number;
  skipped: number;
  message: string;
};

export type ExportResult = {
  libraryId: string;
  libraryName: string;
  fileName: string;
  content: string;
  count: number;
};

export type ExportSelectedOptions = {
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

export type ExportSelectedRequest = {
  picks: GeminiFetchJob[];
  fileLabel: string;
  options: ExportSelectedOptions;
};

export type ExportSelectedResult = {
  fileName: string;
  content: string;
  count: number;
};

export type SearchHit = {
  libraryId: string;
  libraryName: string;
  id: number;
  account: string;
  title: string;
  url: string;
  createdText: string;
  scrapedAt: string;
  notes: string;
  tags: string;
  favorite: boolean;
  bodyStatus: string;
  bodyFetchedAt: string;
  bodyError: string;
  digestStatus: string;
  digestFetchedAt: string;
  digestError: string;
  digestText: string;
  digestOneLiner: string;
  digestKeywords: string;
  rank: number | null;
  // 可选：命中解释（来源/匹配字段等）
  explain?: string | null;
};

export type LinkBody = {
  url: string;
  title: string;
  bodyStatus: string;
  bodyFetchedAt: string;
  bodyError: string;
  bodyText: string;
  bodyJson: string;
  digestText: string;
  digestOneLiner: string;
  digestKeywords: string;
};

export type VectorIndexResult = {
  libraryId: string;
  collection: string;
  indexed: number;
  message: string;
};

export type TantivyIndexResult = {
  ok: boolean;
  message: string;
  libraryId: string;
  indexDir: string;
  tokenizer: string;
  docCount: number;
  elapsedMs: number;
};

export type VectorSearchRequest = {
  query: string;
  libraryIds: string[];
  limit: number;
  favoriteOnly: boolean;
};

export type AccountStat = {
  account: string;
  count: number;
};

export type DetectedBrowserProfile = {
  id: string;
  name: string;
  isDefault: boolean;
};

export type DetectedBrowser = {
  id: string;
  name: string;
  kind: string; // "mac_app" | "win_exe" | "linux_cmd"
  target: string;
  supportsProfiles: boolean;
  profiles: DetectedBrowserProfile[];
};

export type OpenUrlRequest = {
  url: string;
  kind: string; // "system" | "mac_app" | "win_exe" | "linux_cmd"
  target?: string;
  profileDirectory?: string;
  newWindow?: boolean;
};

export type OpenUrlsRequest = {
  urls: string[];
  kind: string; // "system" | "mac_app" | "win_exe" | "linux_cmd"
  target?: string;
  profileDirectory?: string;
  newWindow?: boolean;
};
