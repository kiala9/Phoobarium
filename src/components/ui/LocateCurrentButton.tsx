import type { ButtonHTMLAttributes } from "react";
import { Icon } from "./Icon";

type LocateCurrentButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> & {
  label?: string;
  locating?: boolean;
};

export function LocateCurrentButton({
  className = "",
  label = "定位当前",
  locating = false,
  title,
  type = "button",
  ...props
}: LocateCurrentButtonProps) {
  return (
    <button
      {...props}
      aria-busy={locating}
      aria-label={label}
      className={`locate-current-button${locating ? " is-locating" : ""}${className ? ` ${className}` : ""}`}
      title={title ?? (locating ? "正在定位" : label)}
      type={type}
    >
      <Icon name="locate" size={21} />
    </button>
  );
}
