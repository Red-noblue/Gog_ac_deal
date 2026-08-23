// 本组件在功能内容为空时提供简短说明和对应的本地教程入口。
import { IconBookOpen } from "./icons";
import { TutorialFigure } from "./TutorialFigure";
import { getTutorial, openHelpTopic, type TutorialId } from "../lib/tutorials";

export function TutorialEmptyState(props: { tutorialId: TutorialId; title?: string; summary?: string }) {
  const tutorial = getTutorial(props.tutorialId);
  return (
    <div className="tutorial-empty">
      <button
        className="tutorial-empty-preview"
        type="button"
        onClick={() => openHelpTopic(tutorial.id)}
        aria-label={`查看教程：${tutorial.title}`}
      >
        <TutorialFigure tutorial={tutorial} compact />
      </button>
      <div className="tutorial-empty-copy">
        <div className="tutorial-empty-title">{props.title || tutorial.title}</div>
        <div className="small">{props.summary || tutorial.summary}</div>
        <button className="btn-secondary tutorial-empty-action" type="button" onClick={() => openHelpTopic(tutorial.id)}>
          <IconBookOpen size={16} />
          查看本页教程
        </button>
      </div>
    </div>
  );
}
