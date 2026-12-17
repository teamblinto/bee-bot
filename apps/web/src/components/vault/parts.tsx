import type { Bot } from "@beebot/contracts";
import { Check, CircleX, Eye, EyeOff, LoaderCircle, type LucideIcon } from "lucide-react";
import {
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";

import { checkboxClass } from "../SidePanel";
import { captionClass, smallButton } from "../SettingsParts";
import { iconProps } from "../ui";

export const secondaryButton = `${smallButton} button-outline`;
export const primaryButton = `${smallButton} button-primary`;
export const dangerButton = `${smallButton} button-danger`;
export const smallGhost = smallButton;
export const dialogButton = "button min-h-8 px-3 font-normal";

export const Spinner = () => (
  <LoaderCircle {...iconProps} className="shrink-0 animate-spin motion-reduce:animate-none" />
);

export type MenuItem =
  | "separator"
  | {
      label: string;
      description?: string;
      icon?: LucideIcon;
      danger?: boolean;
      disabled?: boolean;
      checked?: boolean;
      onSelect: () => void;
    };

const menuItemClass =
  "flex min-h-8 w-full items-center gap-2 rounded-row px-2 py-1.5 text-left text-body-s hover:bg-hover focus-visible:bg-hover focus-visible:outline-none disabled:text-ink-disabled disabled:hover:bg-transparent";

// Up and Down wrap through the enabled items; the popover closes on Esc and outside clicks.
function moveFocus(event: KeyboardEvent<HTMLElement>, menu: HTMLElement | null) {
  if ((event.key !== "ArrowDown" && event.key !== "ArrowUp") || !menu?.matches(":popover-open")) {
    return;
  }
  event.preventDefault();
  const items = [...menu.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:enabled')];
  const at = items.indexOf(document.activeElement as HTMLButtonElement);
  const step = event.key === "ArrowDown" ? 1 : -1;
  const next =
    at < 0 ? (step > 0 ? 0 : items.length - 1) : (at + step + items.length) % items.length;
  items[next]?.focus();
}

export function Menu({
  label,
  button,
  buttonClass,
  buttonLabel,
  pressed,
  align = "right",
  items,
}: {
  label: string;
  button: ReactNode;
  buttonClass: string;
  buttonLabel?: string;
  pressed?: boolean;
  align?: "left" | "right";
  items: MenuItem[];
}) {
  const id = useId();
  const anchor = `--vault-menu-${id.replace(/[^\w-]/g, "")}`;
  const checkable = items.some((item) => item !== "separator" && item.checked !== undefined);
  return (
    <>
      <button
        type="button"
        popoverTarget={id}
        aria-haspopup="menu"
        aria-label={buttonLabel}
        aria-pressed={pressed}
        className={buttonClass}
        style={{ anchorName: anchor } as CSSProperties}
        // Opening leaves focus on the button, so the arrows reach into the menu from here too.
        onKeyDown={(event) => moveFocus(event, document.getElementById(id))}
      >
        {button}
      </button>
      <div
        id={id}
        popover="auto"
        role="menu"
        aria-label={label}
        className={`menu m-0 mt-1 min-w-60 p-1 ${align === "right" ? "[position-area:bottom_span-left]" : "[position-area:bottom_span-right]"}`}
        style={{ positionAnchor: anchor } as CSSProperties}
        onKeyDown={(event) => moveFocus(event, event.currentTarget)}
      >
        {items.map((item, index) => {
          const before = items[index - 1];
          return item === "separator" ? (
            <div
              key={`after-${before === "separator" ? "" : before?.label}`}
              role="separator"
              className="my-1 h-px bg-edge-subtle"
            />
          ) : (
            <button
              key={item.label}
              type="button"
              role={checkable ? "menuitemradio" : "menuitem"}
              aria-checked={checkable ? Boolean(item.checked) : undefined}
              popoverTarget={id}
              popoverTargetAction="hide"
              disabled={item.disabled}
              className={`${menuItemClass} ${item.danger ? "text-danger" : ""}`}
              onClick={item.onSelect}
            >
              {item.icon && (
                <item.icon
                  {...iconProps}
                  className={`shrink-0 ${item.disabled ? "" : "text-ink-secondary"}`}
                />
              )}
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{item.label}</span>
                {item.description && (
                  <span className={item.disabled ? "text-caption" : captionClass}>
                    {item.description}
                  </span>
                )}
              </span>
              {checkable && (
                <Check {...iconProps} className={`shrink-0 ${item.checked ? "" : "invisible"}`} />
              )}
            </button>
          );
        })}
      </div>
    </>
  );
}

// The design's dialog: no close button, Cancel takes the focus so Enter can't destroy.
export function Confirm({
  title,
  confirmLabel,
  onConfirm,
  onClose,
  children,
}: {
  title: string;
  confirmLabel: string;
  onConfirm: () => void;
  onClose: () => void;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();

  useEffect(() => {
    if (!dialog.current?.open) {
      dialog.current?.showModal();
    }
  }, []);

  return (
    <dialog
      ref={dialog}
      role="alertdialog"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-body`}
      className="dialog m-auto w-[min(440px,calc(100vw-32px))] flex-col gap-4 border-0 p-6 backdrop:bg-scrim open:flex"
      onClose={onClose}
      onClick={(event) => event.target === dialog.current && dialog.current.close()}
    >
      <h2 id={`${id}-title`} className="text-title-s font-semibold">
        {title}
      </h2>
      <p id={`${id}-body`} className="text-body-s">
        {children}
      </p>
      <div className="flex justify-end gap-2">
        <button
          type="button"
          autoFocus
          className={`${dialogButton} button-outline`}
          onClick={() => dialog.current?.close()}
        >
          Cancel
        </button>
        <button
          type="button"
          className={`${dialogButton} button-danger`}
          onClick={() => {
            onConfirm();
            dialog.current?.close();
          }}
        >
          {confirmLabel}
        </button>
      </div>
    </dialog>
  );
}

// Help under a field, or what's wrong with it.
export function Note({
  id,
  error,
  help,
}: {
  id: string;
  error?: string | undefined;
  help?: string | undefined;
}) {
  if (error) {
    return (
      <p id={id} className="flex items-center gap-1 text-caption text-danger">
        <CircleX {...iconProps} size={12} className="shrink-0" />
        {error}
      </p>
    );
  }
  return help ? (
    <p id={id} className="field-help">
      {help}
    </p>
  ) : null;
}

export function TextField({
  label,
  value,
  onChange,
  error,
  help,
  placeholder,
  autoFocus,
  inputMode,
  maxLength,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  error?: string | undefined;
  help?: string | undefined;
  placeholder?: string;
  autoFocus?: boolean;
  inputMode?: "numeric" | "email" | "tel";
  maxLength?: number;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="field-label">
        {label}
      </label>
      <input
        id={id}
        className="field"
        value={value}
        placeholder={placeholder}
        spellCheck={false}
        autoComplete="off"
        inputMode={inputMode}
        maxLength={maxLength}
        data-autofocus={autoFocus || undefined}
        aria-invalid={error ? true : undefined}
        aria-describedby={error || help ? `${id}-note` : undefined}
        onChange={(event) => onChange(event.target.value)}
      />
      <Note id={`${id}-note`} error={error} help={help} />
    </div>
  );
}

// A value that is typed once and never shown again. The eye only shows what is being typed now.
export function SecretField({
  label,
  noun,
  value,
  onChange,
  error,
  help,
  readOnly,
  autoFocus,
  inputMode,
  field,
}: {
  label: string;
  // "password" makes "Show password" and "Hide password".
  noun: string;
  // Names the input, so a panel can focus it.
  field?: string;
  value: string;
  onChange: (value: string) => void;
  error?: string | undefined;
  help?: string | undefined;
  readOnly?: boolean;
  autoFocus?: boolean;
  inputMode?: "numeric";
}) {
  const id = useId();
  const [shown, setShown] = useState(false);
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="field-label">
        {label}
      </label>
      <span className="relative block">
        <input
          id={id}
          type={shown ? "text" : "password"}
          className="field pr-10"
          value={value}
          readOnly={readOnly}
          spellCheck={false}
          autoComplete="new-password"
          inputMode={inputMode}
          data-field={field}
          data-autofocus={autoFocus || undefined}
          aria-invalid={error ? true : undefined}
          aria-describedby={error || help ? `${id}-note` : undefined}
          onChange={(event) => onChange(event.target.value)}
        />
        <button
          type="button"
          aria-label={`${shown ? "Hide" : "Show"} ${noun}`}
          aria-pressed={shown}
          className="button button-icon button-sm absolute top-1/2 right-1.5 -translate-y-1/2 aria-pressed:bg-brand-surface aria-pressed:text-brand-icon"
          onClick={() => setShown(!shown)}
        >
          {shown ? <EyeOff {...iconProps} /> : <Eye {...iconProps} />}
        </button>
      </span>
      <Note id={`${id}-note`} error={error} help={help} />
    </div>
  );
}

// A saved secret: never shown, only replaced.
export function SavedSecret({
  label,
  shown,
  help,
  replaceLabel,
  onReplace,
}: {
  label: string;
  shown: string;
  help: string;
  replaceLabel: string;
  onReplace: () => void;
}) {
  const id = useId();
  return (
    <div className="flex flex-col gap-1.5">
      <span id={`${id}-label`} className="field-label text-ink-disabled">
        {label}
      </span>
      <input
        className="field"
        value={shown}
        disabled
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-note`}
      />
      <p id={`${id}-note`} className="field-help">
        {help}
      </p>
      <button type="button" className={`${secondaryButton} mt-1 self-start`} onClick={onReplace}>
        {replaceLabel}
      </button>
    </div>
  );
}

// Only bots in a browser box may use the Vault: the others see a screen or a terminal beside the page.
export const botRefusal = (bot: Bot) =>
  ({
    browser: undefined,
    none: "No computer",
    computer: "Sees its whole screen",
    host: "Uses your own computer",
  })[bot.control];

export function Checks({
  legend,
  caption,
  options,
  value,
  onChange,
}: {
  legend: string;
  caption?: string;
  options: { id: string; label: string; disabled?: string | undefined }[];
  value: string[];
  onChange: (value: string[]) => void;
}) {
  const id = useId();
  return (
    <fieldset
      className="flex min-w-0 flex-col gap-2"
      aria-describedby={caption ? `${id}-caption` : undefined}
    >
      <legend className="field-label float-left w-full">{legend}</legend>
      {caption && (
        <p id={`${id}-caption`} className={`-mt-1.5 ${captionClass}`}>
          {caption}
        </p>
      )}
      {options.map((option) => (
        <label
          key={option.id}
          className={`flex min-h-6 items-start gap-2.5 text-body-s ${option.disabled ? "text-ink-disabled" : "cursor-pointer"}`}
        >
          <input
            type="checkbox"
            className={checkboxClass}
            checked={value.includes(option.id)}
            disabled={Boolean(option.disabled)}
            onChange={(event) =>
              onChange(
                event.target.checked
                  ? [...value, option.id]
                  : value.filter((item) => item !== option.id),
              )
            }
          />
          <span className="flex flex-col">
            {option.label}
            {option.disabled && <span className="text-caption">{option.disabled}</span>}
          </span>
        </label>
      ))}
    </fieldset>
  );
}

export function BotChecks({
  bots,
  caption,
  value,
  onChange,
}: {
  bots: Bot[];
  caption: string;
  value: string[];
  onChange: (value: string[]) => void;
}) {
  return (
    <Checks
      legend="Bots that can use it"
      caption={caption}
      options={bots.map((bot) => ({ id: bot.id, label: bot.name, disabled: botRefusal(bot) }))}
      value={value}
      onChange={onChange}
    />
  );
}

export function EmptyBlock({
  icon: Icon,
  title,
  text,
  children,
}: {
  icon: LucideIcon;
  title: string;
  text?: string;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center gap-2 pt-6 pb-8 text-center">
      <span className="mb-1 flex size-10 items-center justify-center rounded-full bg-raised text-ink-secondary">
        <Icon {...iconProps} />
      </span>
      <p className="text-title-s font-semibold">{title}</p>
      {text && <p className="mb-2 text-body-s text-ink-secondary">{text}</p>}
      {children && <div className="flex flex-wrap justify-center gap-2">{children}</div>}
    </div>
  );
}

// "Ada and Max", "Ada, Max and Juno".
export function andList(names: string[]) {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}
