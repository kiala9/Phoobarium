import { createPortal } from "react-dom";
import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Icon, type IconName } from "./Icon";

export type MenuItem = {
  id: string;
  label: string;
  icon?: IconName;
  shortcut?: string;
  disabled?: boolean;
  danger?: boolean;
  checked?: boolean;
  separatorBefore?: boolean;
  onSelect?: () => void | Promise<unknown>;
};

type MenuPoint = { x: number; y: number };

export function MenuSurface({
  anchorRef,
  ariaLabel,
  items,
  onClose,
  onPointerEnter,
  onPointerLeave,
  open,
  point,
  width = 230,
}: {
  anchorRef?: RefObject<HTMLElement | null>;
  ariaLabel: string;
  items: MenuItem[];
  onClose: () => void;
  /** Hover-trigger hosts forward pointer events so the menu stays open while hovered. */
  onPointerEnter?: () => void;
  onPointerLeave?: () => void;
  open: boolean;
  point?: MenuPoint | null;
  width?: number;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ left: -9999, top: -9999 });
  const enabledItems = items.filter((item) => !item.disabled);

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const menu = menuRef.current;
      if (!menu) return;
      const gap = 6;
      const edge = 8;
      const anchor = anchorRef?.current?.getBoundingClientRect();
      const desiredLeft = point?.x ?? anchor?.left ?? edge;
      const desiredTop = point?.y ?? (anchor?.bottom ?? edge) + gap;
      const { width: menuWidth, height: menuHeight } = menu.getBoundingClientRect();
      const left = Math.max(edge, Math.min(desiredLeft, window.innerWidth - menuWidth - edge));
      const belowTop = desiredTop;
      const aboveTop = anchor ? anchor.top - menuHeight - gap : desiredTop - menuHeight;
      const top = belowTop + menuHeight <= window.innerHeight - edge
        ? belowTop
        : Math.max(edge, Math.min(aboveTop, window.innerHeight - menuHeight - edge));
      setPosition({ left, top });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [anchorRef, open, point?.x, point?.y, items.length]);

  useEffect(() => {
    if (!open) return;
    const menu = menuRef.current;
    const first = menu?.querySelector<HTMLElement>("[role=menuitem]:not([aria-disabled=true]), [role=menuitemcheckbox]:not([aria-disabled=true])");
    first?.focus();
    const outside = (event: PointerEvent) => {
      if (!menu?.contains(event.target as Node) && !anchorRef?.current?.contains(event.target as Node)) onClose();
    };
    window.addEventListener("pointerdown", outside, true);
    return () => window.removeEventListener("pointerdown", outside, true);
  }, [anchorRef, onClose, open]);

  if (!open || typeof document === "undefined") return null;

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const focusable = [...(menuRef.current?.querySelectorAll<HTMLElement>("[role=menuitem]:not([aria-disabled=true]), [role=menuitemcheckbox]:not([aria-disabled=true])") ?? [])];
    const current = focusable.indexOf(document.activeElement as HTMLElement);
    if (event.key === "Escape" || event.key === "Tab") {
      onClose();
      anchorRef?.current?.focus();
      return;
    }
    let next = current;
    if (event.key === "ArrowDown") next = (current + 1) % Math.max(1, focusable.length);
    else if (event.key === "ArrowUp") next = (current - 1 + focusable.length) % Math.max(1, focusable.length);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = focusable.length - 1;
    else return;
    event.preventDefault();
    focusable[next]?.focus();
  };

  return createPortal(
    <div
      aria-label={ariaLabel}
      className="menu-surface"
      data-testid="menu-surface"
      onKeyDown={onKeyDown}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      ref={menuRef}
      role="menu"
      style={{ left: position.left, top: position.top, width }}
    >
      {items.map((item) => (
        <div className={item.separatorBefore ? "menu-separator-wrap" : undefined} key={item.id}>
          {item.separatorBefore && <span aria-hidden="true" className="menu-separator" />}
          <button
            aria-checked={item.checked === undefined ? undefined : item.checked}
            aria-disabled={item.disabled || undefined}
            className={`menu-item ${item.danger ? "menu-item--danger" : ""}`}
            disabled={item.disabled}
            onClick={() => {
              onClose();
              void item.onSelect?.();
            }}
            role={item.checked === undefined ? "menuitem" : "menuitemcheckbox"}
            tabIndex={-1}
            type="button"
          >
            <span className="menu-item__icon">{item.checked !== undefined ? (item.checked ? "✓" : "") : item.icon ? <Icon name={item.icon} size={15} /> : null}</span>
            <span>{item.label}</span>
            {item.shortcut && <kbd>{item.shortcut}</kbd>}
          </button>
        </div>
      ))}
      {enabledItems.length === 0 && <span className="menu-empty">没有可用操作</span>}
    </div>,
    document.body,
  );
}

export function MenuButton({
  ariaLabel,
  children,
  className = "icon-button icon-button--quiet",
  disabled = false,
  items,
  testId,
}: {
  ariaLabel: string;
  children: ReactNode;
  className?: string;
  disabled?: boolean;
  items: MenuItem[];
  testId?: string;
}) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  return (
    <>
      <button
        aria-controls={open ? menuId : undefined}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={ariaLabel}
        className={className}
        data-testid={testId}
        disabled={disabled}
        onClick={(event) => {
          event.stopPropagation();
          setOpen((value) => !value);
        }}
        ref={buttonRef}
        type="button"
      >
        {children}
      </button>
      <span id={menuId}>
        <MenuSurface anchorRef={buttonRef} ariaLabel={ariaLabel} items={items} onClose={() => setOpen(false)} open={open} />
      </span>
    </>
  );
}

export function Select({
  ariaLabel,
  className = "custom-select",
  disabled = false,
  onChange,
  options,
  value,
}: {
  ariaLabel: string;
  className?: string;
  disabled?: boolean;
  onChange: (value: string) => void;
  options: Array<{ value: string; label: string; disabled?: boolean }>;
  value: string;
}) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const selected = options.find((option) => option.value === value) ?? options[0];
  return (
    <>
      <button
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={ariaLabel}
        className={className}
        disabled={disabled}
        onClick={() => setOpen((current) => !current)}
        ref={buttonRef}
        type="button"
      >
        <span>{selected?.label ?? "请选择"}</span>
        <Icon name="chevron-right" size={14} />
      </button>
      <MenuSurface
        anchorRef={buttonRef}
        ariaLabel={ariaLabel}
        items={options.map((option) => ({
          id: option.value,
          label: option.label,
          checked: option.value === value,
          disabled: option.disabled,
          onSelect: () => onChange(option.value),
        }))}
        onClose={() => setOpen(false)}
        open={open}
        width={Math.max(190, buttonRef.current?.offsetWidth ?? 0)}
      />
    </>
  );
}
