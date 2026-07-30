import { useEffect, type RefObject } from "react";

export function useMotionIn<T extends HTMLElement>(
  ref: RefObject<T | null>,
  dependency: unknown,
) {
  useEffect(() => {
    const element = ref.current;
    if (!element || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    element.animate(
      [
        { opacity: 0, transform: "translateY(10px) scale(.995)" },
        { opacity: 1, transform: "translateY(0) scale(1)" },
      ],
      { duration: 360, easing: "cubic-bezier(.22,1,.36,1)" },
    );
  }, [dependency, ref]);
}
