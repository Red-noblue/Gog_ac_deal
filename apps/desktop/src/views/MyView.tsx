// 本页面暂时承载帮助中心和工作区布局设置，后续可继续扩展个人功能。
import { IconBookOpen, IconLayoutColumns, IconRefresh } from "../components/icons";
import { TutorialFigure } from "../components/TutorialFigure";
import { getTutorial, TUTORIALS, type TutorialId } from "../lib/tutorials";
import { type WorkspaceLayoutPreset } from "../lib/workspaceLayout";
import { useEffect, useState } from "react";

export type MySection = "home" | "help" | "layout";

type MyViewProps = {
  embedded?: boolean;
  section: MySection;
  tutorialId: TutorialId;
  layoutMode: boolean;
  canAdjustLayout: boolean;
  libraryWidth: number;
  resultsWidth: number;
  layoutPresets: WorkspaceLayoutPreset[];
  activeLayoutPresetId: string | null;
  layoutDirty: boolean;
  onSectionChange: (section: MySection) => void;
  onTutorialChange: (id: TutorialId) => void;
  onEnterLayoutMode: () => void;
  onResetLayout: () => void;
  onApplyLayoutPreset: (id: string) => void;
  onUpdateLayoutPreset: (preset: WorkspaceLayoutPreset) => void;
  onAddLayoutPreset: () => string;
  onDeleteLayoutPreset: (id: string) => void;
  onSaveCurrentLayoutToPreset: (id: string) => void;
  onResetLayoutPresets: () => void;
};

export function MyView(props: MyViewProps) {
  const tutorial = getTutorial(props.tutorialId);
  const [editingPresetId, setEditingPresetId] = useState<string | null>(null);
  const [presetDraft, setPresetDraft] = useState<WorkspaceLayoutPreset | null>(null);

  function editPreset(preset: WorkspaceLayoutPreset) {
    setEditingPresetId(preset.id);
    setPresetDraft({ ...preset });
  }

  function cancelEdit() {
    setEditingPresetId(null);
    setPresetDraft(null);
  }

  function savePreset() {
    if (!presetDraft) return;
    props.onUpdateLayoutPreset(presetDraft);
    cancelEdit();
  }

  useEffect(() => {
    if (!editingPresetId || presetDraft) return;
    const preset = props.layoutPresets.find((item) => item.id === editingPresetId);
    if (preset) setPresetDraft({ ...preset });
  }, [editingPresetId, presetDraft, props.layoutPresets]);

  return (
    <div className={`app ${props.embedded ? "app-embedded" : ""}`}>
      <header className="topbar">
        <div className="topbar-title">我的</div>
        <div className="topbar-search my-tabs" role="tablist" aria-label="我的页面">
          <button className={props.section === "home" ? "my-tab-active" : "btn-secondary"} type="button" onClick={() => props.onSectionChange("home")}>
            概览
          </button>
          <button className={props.section === "help" ? "my-tab-active" : "btn-secondary"} type="button" onClick={() => props.onSectionChange("help")}>
            <IconBookOpen size={16} />
            帮助中心
          </button>
          <button className={props.section === "layout" ? "my-tab-active" : "btn-secondary"} type="button" onClick={() => props.onSectionChange("layout")}>
            <IconLayoutColumns size={16} />
            布局与显示
          </button>
        </div>
      </header>

      <div className="my-view-body">
        {props.section === "home" ? (
          <div className="my-overview">
            <section className="card my-entry-card">
              <div className="my-entry-icon"><IconBookOpen size={22} /></div>
              <div className="my-entry-copy">
                <div className="panel-title">帮助中心</div>
                <div className="small">查看搜索、导入、AI、网络和向量等本地教程。</div>
              </div>
              <button type="button" onClick={() => props.onSectionChange("help")}>打开</button>
            </section>
            <section className="card my-entry-card">
              <div className="my-entry-icon"><IconLayoutColumns size={22} /></div>
              <div className="my-entry-copy">
                <div className="panel-title">工作区布局</div>
                <div className="small">当前宽度：库 {props.libraryWidth}px，结果 {props.resultsWidth}px。</div>
              </div>
              <button type="button" onClick={() => props.onSectionChange("layout")}>设置</button>
            </section>
          </div>
        ) : null}

        {props.section === "help" ? (
          <div className="help-center">
            <aside className="help-topic-list" aria-label="教程列表">
              <div className="panel-title">本地教程</div>
              {TUTORIALS.map((item) => (
                <button
                  key={item.id}
                  className={`help-topic ${item.id === tutorial.id ? "help-topic-active" : ""}`}
                  type="button"
                  onClick={() => props.onTutorialChange(item.id)}
                >
                  <span>{item.title}</span>
                  <span className="small">{item.category}</span>
                </button>
              ))}
            </aside>
            <article className="help-article">
              <div className="small">{tutorial.category}</div>
              <h2>{tutorial.title}</h2>
              <p>{tutorial.summary}</p>
              <TutorialFigure tutorial={tutorial} />
              <ol className="help-steps">
                {tutorial.steps.map((step) => <li key={step}>{step}</li>)}
              </ol>
            </article>
          </div>
        ) : null}

        {props.section === "layout" ? (
          <div className="layout-settings">
            <section className="panel">
              <div className="panel-title">工作区布局</div>
              <div className="small">布局调整模式仅在宽窗口的搜索页启用；中等窗口使用双栏，窄窗口使用单栏切换。</div>
              <div className="layout-width-summary">
                <span className="pill">库 {props.libraryWidth}px</span>
                <span className="pill">结果 {props.resultsWidth}px</span>
                <span className="pill">详情 自动填充</span>
                {props.layoutDirty ? <span className="pill pill-warn">当前布局未保存到预设</span> : null}
              </div>
              <div className="row layout-settings-actions">
                <button type="button" disabled={!props.canAdjustLayout} onClick={props.onEnterLayoutMode}>
                  <IconLayoutColumns size={16} />
                  {props.layoutMode ? "继续调整布局" : "进入布局调整模式"}
                </button>
                <button className="btn-secondary" type="button" onClick={props.onResetLayout}>
                  <IconRefresh size={16} />
                  应用默认布局
                </button>
              </div>
              {!props.canAdjustLayout ? <div className="small">当前窗口未达到宽布局条件（至少 1080px），请先增大窗口宽度。</div> : null}
            </section>

            <section className="panel layout-preset-panel">
              <div className="layout-preset-header">
                <div>
                  <div className="panel-title">可编辑布局预设</div>
                  <div className="small">预设名称和两栏宽度都可以修改；内置预设可恢复，自定义预设可以删除。</div>
                </div>
                <button type="button" onClick={() => { cancelEdit(); setEditingPresetId(props.onAddLayoutPreset()); }}>新建预设</button>
              </div>
              <div className="layout-preset-list">
                {props.layoutPresets.map((preset) => {
                  const editing = editingPresetId === preset.id && presetDraft;
                  return (
                    <div className={`layout-preset-row ${props.activeLayoutPresetId === preset.id ? "layout-preset-active" : ""}`} key={preset.id}>
                      {editing ? (
                        <div className="layout-preset-editor">
                          <input
                            aria-label="预设名称"
                            value={presetDraft.name}
                            onChange={(event) => setPresetDraft({ ...presetDraft, name: event.currentTarget.value })}
                          />
                          <label>库 <input type="number" min={220} max={460} value={presetDraft.libraryWidth} onChange={(event) => setPresetDraft({ ...presetDraft, libraryWidth: Number(event.currentTarget.value) })} /></label>
                          <label>结果 <input type="number" min={280} max={680} value={presetDraft.resultsWidth} onChange={(event) => setPresetDraft({ ...presetDraft, resultsWidth: Number(event.currentTarget.value) })} /></label>
                          <button type="button" onClick={savePreset}>保存</button>
                          <button className="btn-secondary" type="button" onClick={cancelEdit}>取消</button>
                        </div>
                      ) : (
                        <>
                          <div className="layout-preset-copy">
                            <strong>{preset.name}</strong>
                            <span className="small">库 {preset.libraryWidth}px · 结果 {preset.resultsWidth}px {preset.builtIn ? "· 内置" : "· 自定义"}</span>
                          </div>
                          <div className="layout-preset-actions">
                            <button className="btn-secondary" type="button" onClick={() => props.onApplyLayoutPreset(preset.id)}>
                              应用
                            </button>
                            {props.activeLayoutPresetId === preset.id && props.layoutDirty ? (
                              <button type="button" onClick={() => props.onSaveCurrentLayoutToPreset(preset.id)}>保存当前</button>
                            ) : null}
                            <button className="btn-secondary" type="button" onClick={() => editPreset(preset)}>编辑</button>
                            {!preset.builtIn ? <button className="btn-danger" type="button" onClick={() => props.onDeleteLayoutPreset(preset.id)}>删除</button> : null}
                          </div>
                        </>
                      )}
                    </div>
                  );
                })}
              </div>
              <button className="btn-secondary" type="button" onClick={props.onResetLayoutPresets}>恢复内置预设</button>
            </section>
          </div>
        ) : null}
      </div>
    </div>
  );
}
