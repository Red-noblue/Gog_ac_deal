import "./App.css";
import { Suspense, lazy } from "react";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { DetailView } from "./views/DetailView";
import { LicenseView } from "./views/LicenseView";
import { MainView } from "./views/MainView";
import { NetworkView } from "./views/NetworkView";
import { TrashView } from "./views/TrashView";
import { VectorView } from "./views/VectorView";
import { ViewerView } from "./views/ViewerView";
import { BulkSettingsView } from "./views/BulkSettingsView";
import { AiKeysView } from "./views/AiKeysView";

const LazyUniverseView = lazy(() => import("./views/UniverseView").then((m) => ({ default: m.UniverseView })));

export default function App() {
  const view = new URLSearchParams(window.location.search).get("view");
  const content =
    view === "detail" ? (
      <DetailView />
    ) : view === "license" ? (
      <LicenseView />
    ) : view === "trash" ? (
      <TrashView />
    ) : view === "vector" ? (
      <VectorView />
    ) : view === "network" ? (
      <NetworkView />
    ) : view === "bulk_settings" ? (
      <BulkSettingsView />
    ) : view === "ai_keys" ? (
      <AiKeysView />
    ) : view === "viewer" ? (
      <ViewerView />
    ) : view === "universe" ? (
      <Suspense
        fallback={
          <div className="app">
            <div className="empty">加载中…</div>
          </div>
        }
      >
        <LazyUniverseView />
      </Suspense>
    ) : (
      <MainView />
    );

  return <ErrorBoundary>{content}</ErrorBoundary>;
}
