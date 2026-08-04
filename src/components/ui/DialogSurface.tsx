import { type FormEvent, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

type DialogRequest =
  | {
      kind: "confirm";
      title: string;
      message: string;
      confirmLabel: string;
      resolve: (value: boolean) => void;
    }
  | {
      kind: "prompt";
      title: string;
      message: string;
      initialValue: string;
      confirmLabel: string;
      resolve: (value: string | null) => void;
    };

const requestDialog = (request: DialogRequest) => {
  window.dispatchEvent(new CustomEvent<DialogRequest>("phoobarium:dialog", { detail: request }));
};

export const confirmDialog = (message: string, title = "请确认", confirmLabel = "确认") =>
  new Promise<boolean>((resolve) => requestDialog({ kind: "confirm", title, message, confirmLabel, resolve }));

export const promptDialog = (message: string, initialValue = "", title = "输入名称", confirmLabel = "保存") =>
  new Promise<string | null>((resolve) =>
    requestDialog({ kind: "prompt", title, message, initialValue, confirmLabel, resolve }),
  );

export function DialogHost() {
  const [request, setRequest] = useState<DialogRequest | null>(null);
  const [value, setValue] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLFormElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const onRequest = (event: Event) => {
      const next = (event as CustomEvent<DialogRequest>).detail;
      if (!dialogRef.current?.contains(document.activeElement)) {
        returnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      }
      setRequest((current) => {
        if (current?.kind === "confirm") current.resolve(false);
        if (current?.kind === "prompt") current.resolve(null);
        return next;
      });
      setValue(next.kind === "prompt" ? next.initialValue : "");
    };
    window.addEventListener("phoobarium:dialog", onRequest);
    return () => window.removeEventListener("phoobarium:dialog", onRequest);
  }, []);

  useEffect(() => {
    if (!request) return;
    const appShell = document.querySelector<HTMLElement>(".app-shell");
    const previousInert = appShell?.inert ?? false;
    const previousAriaHidden = appShell?.getAttribute("aria-hidden") ?? null;
    if (appShell) {
      appShell.inert = true;
      appShell.setAttribute("aria-hidden", "true");
    }
    const timer = window.setTimeout(() => {
      if (request.kind === "prompt") {
        inputRef.current?.focus();
        inputRef.current?.select();
      } else {
        cancelRef.current?.focus();
      }
    }, 0);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (request.kind === "confirm") request.resolve(false);
        else request.resolve(null);
        setRequest(null);
        window.setTimeout(() => returnFocusRef.current?.focus(), 0);
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = [...(dialogRef.current?.querySelectorAll<HTMLElement>(
        "button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex='-1'])",
      ) ?? [])];
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onKeyDown);
      if (appShell) {
        appShell.inert = previousInert;
        if (previousAriaHidden === null) appShell.removeAttribute("aria-hidden");
        else appShell.setAttribute("aria-hidden", previousAriaHidden);
      }
    };
  }, [request]);

  const close = (accepted: boolean) => {
    if (!request) return;
    if (request.kind === "confirm") request.resolve(accepted);
    else request.resolve(accepted ? value : null);
    setRequest(null);
    window.setTimeout(() => returnFocusRef.current?.focus(), 0);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (request?.kind === "prompt" && !value.trim()) return;
    close(true);
  };

  if (!request) return null;

  return createPortal(
    <div className="dialog-scrim" onMouseDown={() => close(false)} role="presentation">
      <form
        aria-labelledby="phoobarium-dialog-title"
        aria-modal="true"
        className="dialog-surface"
        onMouseDown={(event) => event.stopPropagation()}
        onSubmit={submit}
        ref={dialogRef}
        role="dialog"
      >
        <h2 id="phoobarium-dialog-title">{request.title}</h2>
        <p>{request.message}</p>
        {request.kind === "prompt" && (
          <input onChange={(event) => setValue(event.target.value)} ref={inputRef} value={value} />
        )}
        <div className="dialog-surface__actions">
          <button className="secondary-button" onClick={() => close(false)} ref={cancelRef} type="button">取消</button>
          <button className="primary-button primary-button--compact" type="submit">{request.confirmLabel}</button>
        </div>
      </form>
    </div>,
    document.body,
  );
}
