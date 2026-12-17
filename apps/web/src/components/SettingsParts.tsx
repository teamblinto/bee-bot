import {
  ChevronDown,
  CircleCheck,
  CircleX,
  FileText,
  Info,
  type LucideIcon,
  X,
} from "lucide-react";
import { type ReactNode, useEffect, useEffectEvent, useId, useRef, useState } from "react";

import { dismissToast, useToasts } from "../toast";
import { iconProps } from "./ui";

export const smallButton = "button button-sm gap-1.5 px-2";
export const captionClass = "text-caption text-ink-secondary";

export function PageTitle({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2 pb-2">
      <h3 className="text-heading font-semibold tracking-normal">{title}</h3>
      {children}
    </div>
  );
}

export function Section({
  title,
  actions,
  children,
}: {
  title: string;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <div
        className={`flex flex-wrap items-center gap-2 ${actions === undefined ? "" : "min-h-9"}`}
      >
        <h4 id={id} className="text-title-s font-semibold">
          {title}
        </h4>
        <span className={`flex-1 ${actions ? "max-sm:basis-full" : ""}`} />
        {actions}
      </div>
      <div>{children}</div>
    </section>
  );
}

// One line of a section: icon, title over captions, and what it offers on the right.
export function Line({
  icon: Icon,
  title,
  caption,
  children,
}: {
  icon: LucideIcon;
  title: string;
  caption?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex items-center gap-3 border-b border-edge-subtle py-3">
      <Icon {...iconProps} className="shrink-0 text-ink-secondary" />
      <div className="min-w-0 flex-1">
        <p className="text-body-s font-medium">{title}</p>
        {caption && <div className={captionClass}>{caption}</div>}
      </div>
      {children}
    </div>
  );
}

// Over the page without covering it: the page behind stays usable, as the design has it.
export function Panel({
  title,
  status,
  start,
  footer,
  onClose,
  onSubmit,
  children,
}: {
  title: string;
  // Why the main button is off, or what the form's state is.
  status?: ReactNode;
  // Left of the status, such as a Delete button.
  start?: ReactNode;
  footer?: ReactNode;
  onClose: () => void;
  onSubmit?: () => void;
  children: ReactNode;
}) {
  const panel = useRef<HTMLFormElement>(null);
  const id = useId();
  const onEscape = useEffectEvent((event: KeyboardEvent) => {
    if (
      event.key === "Escape" &&
      !event.defaultPrevented &&
      !document.querySelector("dialog[open], [popover]:popover-open")
    ) {
      onClose();
    }
  });

  useEffect(() => {
    const opener = document.activeElement;
    const first = panel.current?.querySelector<HTMLElement>("[data-autofocus]");
    (first ?? panel.current)?.focus();
    document.addEventListener("keydown", onEscape);
    return () => {
      document.removeEventListener("keydown", onEscape);
      if (opener instanceof HTMLElement && opener.isConnected) {
        opener.focus();
      }
    };
  }, []);

  return (
    <form
      ref={panel}
      role="dialog"
      aria-labelledby={id}
      tabIndex={-1}
      noValidate
      autoComplete="off"
      className="fixed inset-y-0 right-0 z-30 flex w-[440px] flex-col border-l border-edge-subtle bg-card text-ink shadow-panel outline-none max-[900px]:w-full"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit?.();
      }}
    >
      <header className="flex h-14 shrink-0 items-center border-b border-edge-subtle pr-3 pl-4">
        <h3 id={id} className="min-w-0 flex-1 truncate text-title-s font-semibold">
          {title}
        </h3>
        <button type="button" className="button button-icon" aria-label="Close" onClick={onClose}>
          <X {...iconProps} />
        </button>
      </header>
      <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-6">{children}</div>
      {footer && (
        <footer className="flex shrink-0 items-center gap-2 border-t border-edge-subtle p-4">
          {start}
          <div role="status" className={`min-w-0 flex-1 ${captionClass}`}>
            {status}
          </div>
          {footer}
        </footer>
      )}
    </form>
  );
}

export function FileChip({ name, detail }: { name: string; detail?: string }) {
  return (
    <p className="flex min-h-9 items-center gap-2 rounded-field bg-sidebar px-3 py-2 text-body-s">
      <FileText {...iconProps} className="shrink-0 text-ink-secondary" />
      <span className="min-w-0 truncate">{name}</span>
      {detail && <span className={`shrink-0 ${captionClass}`}>{detail}</span>}
    </p>
  );
}

export function Banner({ children }: { children: ReactNode }) {
  return (
    <div className="flex gap-2 rounded-card border border-edge-subtle bg-sidebar p-3 text-body-s">
      <Info {...iconProps} className="mt-0.5 shrink-0 text-ink-secondary" />
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

// `detail` is more for the curious, folded away.
export function Problem({
  text,
  detail,
  children,
}: {
  text: string;
  detail?: string | undefined;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div role="alert" className="flex gap-2 text-body-s">
      <CircleX {...iconProps} className="mt-0.5 shrink-0 text-danger-status" />
      <div className="flex min-w-0 flex-1 flex-col items-start gap-2">
        <p>{text}</p>
        {(children || detail) && (
          <div className="flex flex-wrap gap-2">
            {children}
            {detail && (
              <button
                type="button"
                className={smallButton}
                aria-expanded={open}
                aria-controls={id}
                onClick={() => setOpen(!open)}
              >
                Details
                <ChevronDown {...iconProps} size={14} className={open ? "rotate-180" : undefined} />
              </button>
            )}
          </div>
        )}
        {detail && open && (
          <p id={id} className={`break-words ${captionClass}`}>
            {detail}
          </p>
        )}
      </div>
    </div>
  );
}

export function Progress({ label, done, total }: { label: string; done: number; total: number }) {
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={total}
      aria-valuenow={done}
      className="h-1 overflow-hidden rounded-[2px] bg-raised"
    >
      <div
        className="h-full bg-brand-fill transition-[width] duration-200 ease-linear motion-reduce:transition-none"
        style={{ width: `${total > 0 ? Math.min(100, (done / total) * 100) : 0}%` }}
      />
    </div>
  );
}

// Mounted once in the main area, so a toast outlives the page that raised it and centres beside the sidebar.
export function Toasts() {
  const toasts = useToasts();
  return (
    <div
      role="status"
      className="pointer-events-none absolute inset-x-0 bottom-8 z-[60] flex flex-col items-center gap-2"
    >
      {toasts.map(({ id, text, action }) => (
        <div
          key={id}
          className="menu pointer-events-auto flex min-w-[300px] items-center gap-2 py-2 pr-2 pl-3 text-body-s transition-[opacity,translate] duration-200 motion-reduce:transition-none starting:translate-y-2 starting:opacity-0"
        >
          <CircleCheck {...iconProps} className="shrink-0 text-success-status" />
          <span className="flex-1">{text}</span>
          {action && (
            <button
              type="button"
              className={smallButton}
              onClick={() => {
                dismissToast(id);
                action.onSelect();
              }}
            >
              {action.label}
            </button>
          )}
          <button
            type="button"
            aria-label="Dismiss"
            className="button button-icon button-sm"
            onClick={() => dismissToast(id)}
          >
            <X {...iconProps} />
          </button>
        </div>
      ))}
    </div>
  );
}
