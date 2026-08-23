import { invoke } from "@tauri-apps/api/core";
import type {
  AccountStat,
  AgentChatRequest,
  AgentChatResponse,
  BootstrapResponse,
  DetectedBrowser,
  ExportResult,
  ExportSelectedRequest,
  ExportSelectedResult,
  ImportResult,
  LibraryInfo,
  MeiliIndexResult,
  MeiliInstallResult,
  MeiliStatus,
  NetworkSettings,
  OpenUrlRequest,
  OpenUrlsRequest,
  AiSetConfigRequest,
  AiSecretsRaw,
  AiStatus,
  SynonymsReadRequest,
  SynonymsWriteRequest,
  SynonymsReadResult,
  SummarizeProviderInfo,
  SummarizeProviderSmokeItem,
  SummarizeAutotuneStatus,
  NetTestResult,
  GeminiFetchJob,
  GeminiFetchStatus,
  DigestJob,
  DigestStatus,
  DigestMonitorSnapshot,
  DigestStartOptions,
  QdrantInstallResult,
  QdrantSetConfigRequest,
  QdrantStatus,
  SearchHit,
  LinkBody,
  TantivyIndexResult,
  VectorIndexResult,
  VectorSearchRequest,
} from "./types";

export const api = {
  bootstrap: () => invoke<BootstrapResponse>("app_bootstrap"),

  librariesList: () => invoke<LibraryInfo[]>("libraries_list"),
  libraryCreate: (name: string) => invoke<LibraryInfo>("library_create", { name }),
  librarySetDefault: (libraryId: string) => invoke("library_set_default", { libraryId }),
  libraryDelete: (libraryId: string, deleteFile: boolean) =>
    invoke("library_delete", { libraryId, deleteFile }),

  importData: (libraryId: string, fileName: string, content: string) =>
    invoke<ImportResult>("import_data", { libraryId, fileName, content }),

  exportLibrary: (libraryId: string) => invoke<ExportResult>("export_library", { libraryId }),
  exportSelected: (req: ExportSelectedRequest) => invoke<ExportSelectedResult>("export_selected", { req }),

  search: (req: {
    query: string;
    libraryIds: string[];
    limit: number;
    favoriteOnly: boolean;
    keywordEngine?: string; // "fts" | "tantivy"
    keywordTokenizer?: string; // "jieba" | "lindera"
  }) => invoke<SearchHit[]>("search", { req }),

  tantivyIndexRebuild: (libraryId: string, tokenizer?: string) =>
    invoke<TantivyIndexResult>("tantivy_index_rebuild", { libraryId, tokenizer }),

  vectorSearch: (req: VectorSearchRequest) => invoke<SearchHit[]>("vector_search", { req }),
  vectorIndexRebuild: (libraryId: string) => invoke<VectorIndexResult>("vector_index_rebuild", { libraryId }),

  accountsList: (req: { libraryIds: string[]; limit: number }) => invoke<AccountStat[]>("accounts_list", { req }),

  linkUpdate: (req: {
    libraryId: string;
    id: number;
    notes?: string;
    tags?: string;
    favorite?: boolean;
  }) => invoke("link_update", { req }),

  linkGetBody: (libraryId: string, id: number) => invoke<LinkBody>("link_get_body", { libraryId, id }),

  trashRestore: (libraryId: string) => invoke("trash_restore", { libraryId }),
  trashDelete: (libraryId: string) => invoke("trash_delete", { libraryId }),
  trashSetAutoCleanDays: (days: number) => invoke<number>("trash_set_auto_clean_days", { days }),
  trashEmpty: () => invoke<number>("trash_empty"),

  systemDetectBrowsers: () => invoke<DetectedBrowser[]>("system_detect_browsers"),
  systemOpenUrl: (req: OpenUrlRequest) => invoke("system_open_url", { req }),
  systemOpenUrls: (req: OpenUrlsRequest) => invoke("system_open_urls", { req }),

  aiStatus: () => invoke<AiStatus>("ai_status"),
  aiSecretsRead: () => invoke<AiSecretsRaw>("ai_secrets_read"),
  aiSecretsWrite: (content: string) => invoke<string>("ai_secrets_write", { content }),
  synonymsRead: (req: SynonymsReadRequest) => invoke<SynonymsReadResult>("synonyms_read", { req }),
  synonymsWrite: (req: SynonymsWriteRequest) => invoke<SynonymsReadResult>("synonyms_write", { req }),
  aiSummarizeProviders: () => invoke<SummarizeProviderInfo[]>("ai_summarize_providers"),
  aiSummarizeProvidersSmoke: () => invoke<SummarizeProviderSmokeItem[]>("ai_summarize_providers_smoke"),
  aiSummarizeAutotuneStart: () => invoke<SummarizeAutotuneStatus>("ai_summarize_autotune_start"),
  aiSummarizeAutotuneStop: () => invoke<SummarizeAutotuneStatus>("ai_summarize_autotune_stop"),
  aiSummarizeAutotuneStatus: () => invoke<SummarizeAutotuneStatus>("ai_summarize_autotune_status"),
  aiSummarizeProviderModels: (providerId: string) => invoke<string[]>("ai_summarize_provider_models", { providerId }),
  aiSetSummarizeModelOverride: (providerId: string, model: string) =>
    invoke("ai_set_summarize_model_override", { providerId, model }),
  aiSetConfig: (req: AiSetConfigRequest) => invoke("ai_set_config", { req }),

  netSetSettings: (network: NetworkSettings) => invoke<NetworkSettings>("net_set_settings", { network }),
  netTest: (module: string, url: string) => invoke<NetTestResult>("net_test", { module, url }),
  netTestWithSettings: (network: NetworkSettings, module: string, url: string) =>
    invoke<NetTestResult>("net_test_with_settings", { network, module, url }),

  geminiFetchStartJobs: (jobs: GeminiFetchJob[]) => invoke<GeminiFetchStatus>("gemini_fetch_start_jobs", { jobs }),
  geminiFetchStartMissing: (libraryId: string) => invoke<GeminiFetchStatus>("gemini_fetch_start_missing", { libraryId }),
  geminiFetchStartMissingForLibraries: (libraryIds: string[]) =>
    invoke<GeminiFetchStatus>("gemini_fetch_start_missing_for_libraries", { libraryIds }),
  geminiFetchStop: () => invoke<GeminiFetchStatus>("gemini_fetch_stop"),
  geminiFetchStatus: () => invoke<GeminiFetchStatus>("gemini_fetch_status"),

  digestStartJobs: (jobs: DigestJob[], opts?: DigestStartOptions) => invoke<DigestStatus>("digest_start_jobs", { jobs, opts }),
  digestStartMissingForLibraries: (libraryIds: string[], opts?: DigestStartOptions) =>
    invoke<DigestStatus>("digest_start_missing_for_libraries", { libraryIds, opts }),
  digestStop: () => invoke<DigestStatus>("digest_stop"),
  digestStatus: () => invoke<DigestStatus>("digest_status"),
  digestMonitorStatus: () => invoke<DigestMonitorSnapshot>("digest_monitor_status"),
  digestFilterJobs: (jobs: DigestJob[]) => invoke<DigestJob[]>("digest_filter_jobs", { jobs }),

  licenseFetchJson: <T>(req: {
    baseUrl: string;
    path: string;
    method: string;
    licenseKey?: string;
    adminKey?: string;
    body?: unknown;
  }) => invoke<T>("license_fetch_json", { req }),

  qdrantSetConfig: (req: QdrantSetConfigRequest) => invoke("qdrant_set_config", { req }),
  qdrantInstallIfNeeded: () => invoke<QdrantInstallResult>("qdrant_install_if_needed"),
  qdrantStart: () => invoke<QdrantStatus>("qdrant_start"),
  qdrantStop: () => invoke<QdrantStatus>("qdrant_stop"),
  qdrantStatus: () => invoke<QdrantStatus>("qdrant_status"),

  meiliInstallIfNeeded: () => invoke<MeiliInstallResult>("meili_install_if_needed"),
  meiliStart: () => invoke<MeiliStatus>("meili_start"),
  meiliStop: () => invoke<MeiliStatus>("meili_stop"),
  meiliStatus: () => invoke<MeiliStatus>("meili_status"),
  meiliIndexRebuild: (libraryId: string) => invoke<MeiliIndexResult>("meili_index_rebuild", { libraryId }),

  agentChat: (req: AgentChatRequest) => invoke<AgentChatResponse>("agent_chat", { req }),
};
