// 本组件按纵向滚动展示教程的图片、GIF、视频和操作标注。
import { useMemo, type CSSProperties } from "react";
import { getTutorialMedia, type Tutorial, type TutorialMarker } from "../lib/tutorials";

export function TutorialFigure(props: { tutorial: Tutorial; compact?: boolean }) {
  const { tutorial, compact = false } = props;
  const media = useMemo(() => getTutorialMedia(tutorial), [tutorial]);
  const visibleMedia = compact ? media.slice(0, 1) : media;
  const markerStyle = (marker: TutorialMarker): CSSProperties => ({
    left: `${marker.x}%`,
    top: `${marker.y}%`,
    width: marker.width ? `${marker.width}%` : undefined,
    height: marker.height ? `${marker.height}%` : undefined,
    borderColor: marker.color || undefined,
    backgroundColor: marker.kind === "highlight" ? `${marker.color || "#facc15"}55` : undefined,
  });

  return (
    <figure className={`tutorial-figure ${compact ? "tutorial-figure-compact" : ""}`}>
      {visibleMedia.map((item, mediaIndex) => (
        <div className="tutorial-media-item" key={`${item.src}-${mediaIndex}`}>
          {!compact ? (
            <div className="tutorial-media-step-heading">
              <span>步骤 {mediaIndex + 1}</span>
              <span>{item.type === "video" ? "视频" : item.type === "gif" ? "GIF 动图" : "操作截图"}</span>
            </div>
          ) : null}
          <div className="tutorial-media-stage">
            {item.type === "video" ? (
              <video controls preload="metadata" poster={item.poster} aria-label={item.alt}>
                <source src={item.src} />
              </video>
            ) : (
              <img src={item.src} alt={item.alt} loading="eager" />
            )}
            {(item.markers ?? []).map((marker, markerIndex) => (
              <span
                key={`${marker.x}-${marker.y}-${marker.label || markerIndex}`}
                className={`tutorial-marker tutorial-marker-${marker.kind || "label"}`}
                style={markerStyle(marker)}
              >
                {marker.label || null}
              </span>
            ))}
          </div>
          {!compact && item.caption ? <figcaption className="tutorial-media-caption">{item.caption}</figcaption> : null}
        </div>
      ))}
    </figure>
  );
}
