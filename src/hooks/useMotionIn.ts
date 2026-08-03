import { useEffect, type RefObject } from "react";

type MotionInOptions = {
  duration?: number;
  easing?: string;
  initialOpacity?: number;
  translateY?: number;
  scale?: number;
};

export function useMotionIn<T extends HTMLElement>(
  ref: RefObject<T | null>,
  dependency: unknown,
  options: MotionInOptions = {},
) {
  const duration = options.duration ?? 360;
  const easing = options.easing ?? "cubic-bezier(.22,1,.36,1)";
  const initialOpacity = options.initialOpacity ?? 0;
  const translateY = options.translateY ?? 10;
  const scale = options.scale ?? .995;
  useEffect(() => {
    const element = ref.current;
    if (!element || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const animation = element.animate(
      [
        { opacity: initialOpacity, transform: `translateY(${translateY}px) scale(${scale})` },
        { opacity: 1, transform: "translateY(0) scale(1)" },
      ],
      { duration, easing },
    );
    return () => animation.cancel();
  }, [dependency, duration, easing, initialOpacity, ref, scale, translateY]);
}
