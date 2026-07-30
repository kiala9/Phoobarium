import type { CSSProperties } from "react";

type CoverArtProps = {
  hue: number;
  title: string;
  size?: "tiny" | "small" | "medium" | "large" | "hero";
  circle?: boolean;
  className?: string;
  label?: string;
  missing?: boolean;
};

export function CoverArt({
  hue,
  title,
  size = "medium",
  circle = false,
  className = "",
  label,
  missing = false,
}: CoverArtProps) {
  const showMissingCover =
    missing ||
    (size === "hero" &&
      typeof window !== "undefined" &&
      new URLSearchParams(window.location.search).get("e2e") === "no-cover");
  const style = {
    "--cover-hue": hue,
    "--cover-hue-2": (hue + 68) % 360,
  } as CSSProperties;

  return (
    <div
      aria-label={`${title} 封面`}
      className={`cover-art cover-art--${size} ${circle ? "cover-art--circle" : ""} ${showMissingCover ? "cover-art--missing" : ""} ${className}`}
      role="img"
      style={style}
    >
      {showMissingCover && (
        <span className="cover-art__missing" data-testid="no-cover-state">
          <span>FOO</span>
          <span>BAKA</span>
        </span>
      )}
      <div className="cover-art__noise" />
      <span className="cover-art__orb cover-art__orb--one" />
      <span className="cover-art__orb cover-art__orb--two" />
      {label && <span className="cover-art__label">{label}</span>}
    </div>
  );
}
