import { CircleCheck, type LucideIcon, Moon, PanelLeft, Sun, Volume2, X } from "lucide-react";
import { type ReactNode, useEffect, useId, useState } from "react";

import { defaultSettings, savePreferences, type SoundKind, usePreferences } from "../preferences";
import { playSound, soundKinds } from "../sounds";
import { Avatar } from "./Avatar";
import { iconProps, switchClass, SystemTheme } from "./ui";

const toastMs = 5000;

const sections = [
  { value: "appearance", label: "Appearance", Icon: SystemTheme },
  { value: "sounds", label: "Sounds", Icon: Volume2 },
] as const;

const soundRows: Record<SoundKind, { label: string; help: string }> = {
  waiting: { label: "Waiting on you", help: "A bot needs your answer." },
  failed: { label: "Failed", help: "A run didn’t finish because of an error." },
  finished: { label: "Finished", help: "A run is done." },
};

const buttonClass = "button min-h-8 px-3 font-normal";

function Segmented<T extends string>({
  label,
  value,
  options,
  disabled = false,
  onChange,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string; Icon?: LucideIcon }>;
  disabled?: boolean;
  onChange: (value: T) => void;
}) {
  const name = useId();
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="inline-flex gap-0.5 rounded-field bg-raised p-0.5"
    >
      {options.map((option) => (
        <label
          key={option.value}
          className="relative inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-[6px] px-3 text-body-s whitespace-nowrap text-ink-secondary hover:text-ink has-checked:bg-card has-checked:text-ink has-checked:shadow-(--shadow-segment) has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-focus has-disabled:cursor-not-allowed has-disabled:text-ink-disabled forced-colors:has-checked:outline-2"
        >
          <input
            type="radio"
            name={name}
            className="sr-only"
            checked={option.value === value}
            disabled={disabled}
            onChange={() => onChange(option.value)}
          />
          {option.Icon && <option.Icon {...iconProps} />}
          {option.label}
        </label>
      ))}
    </div>
  );
}

// Caption text on a body line, which is what gives the design's rows their height.
function Help({ id, children }: { id?: string; children: string }) {
  return (
    <p id={id} className="text-body-s">
      <span className="text-caption text-ink-secondary">{children}</span>
    </p>
  );
}

function Row({
  label,
  help,
  children,
}: {
  label: string;
  help?: string | undefined;
  children: ReactNode;
}) {
  return (
    <div className="flex items-center gap-x-6 gap-y-2 py-2 max-sm:flex-wrap">
      <div className="flex-1 max-sm:basis-full">
        <p className="text-body-s font-medium">{label}</p>
        {help && <Help>{help}</Help>}
      </div>
      {children}
    </div>
  );
}

function SectionTitle({ title, children }: { title: string; children: string }) {
  return (
    <>
      <h3 className="mb-1 text-heading font-semibold tracking-normal">{title}</h3>
      <p className="mb-2 text-body-s text-ink-secondary">{children}</p>
    </>
  );
}

function Appearance({ onReset }: { onReset: () => void }) {
  const { theme, width, text, density } = usePreferences();
  return (
    <>
      <SectionTitle title="Appearance">Changes save as you go, on this computer.</SectionTitle>
      <Row label="Theme">
        <Segmented
          label="Theme"
          value={theme}
          options={[
            { value: "light", label: "Light", Icon: Sun },
            { value: "dark", label: "Dark", Icon: Moon },
            { value: "system", label: "Match system", Icon: SystemTheme },
          ]}
          onChange={(value) => savePreferences({ theme: value })}
        />
      </Row>
      <Row label="Conversation width" help="How wide chats and rooms are.">
        <Segmented
          label="Conversation width"
          value={width}
          options={[
            { value: "narrow", label: "Narrow" },
            { value: "default", label: "Default" },
            { value: "wide", label: "Wide" },
            { value: "full", label: "Full" },
          ]}
          onChange={(value) => savePreferences({ width: value })}
        />
      </Row>
      <Row label="Text size" help="For chat text only.">
        <Segmented
          label="Text size"
          value={text}
          options={[
            { value: "small", label: "Small" },
            { value: "default", label: "Default" },
            { value: "large", label: "Large" },
          ]}
          onChange={(value) => savePreferences({ text: value })}
        />
      </Row>
      <Row label="Density" help="Row height in the sidebar, work log and Audit.">
        <Segmented
          label="Density"
          value={density}
          options={[
            { value: "comfortable", label: "Comfortable" },
            { value: "compact", label: "Compact" },
          ]}
          onChange={(value) => savePreferences({ density: value })}
        />
      </Row>
      <div className="mt-2 flex flex-col gap-2 rounded-field border border-edge-subtle bg-sidebar p-4">
        <p className="text-caption text-ink-secondary">Preview</p>
        <div className="flex flex-col gap-1.5">
          <p className="flex items-center gap-2">
            <Avatar seed={0} tight className="size-6" />
            <span className="text-body-s font-medium">Ada</span>
            <span className="text-caption text-ink-secondary">10:42</span>
          </p>
          <p className="pl-8 text-chat">
            Done. The tests found that the Privacy link opened a new tab, so I fixed it. All three
            links pass now.
          </p>
        </div>
      </div>
      <div className="flex justify-end pt-4">
        <button type="button" className={buttonClass} onClick={onReset}>
          Reset to defaults
        </button>
      </div>
    </>
  );
}

function SoundRow({ kind }: { kind: SoundKind }) {
  const { sounds } = usePreferences();
  const id = useId();
  const { label, help } = soundRows[kind];
  return (
    <div className="flex items-center gap-6 py-2">
      <div className="flex-1">
        <label htmlFor={id} className="block text-body-s font-medium">
          {label}
        </label>
        <Help id={`${id}-help`}>{help}</Help>
      </div>
      <input
        id={id}
        type="checkbox"
        role="switch"
        aria-describedby={`${id}-help`}
        className={switchClass}
        checked={sounds[kind]}
        onChange={(event) =>
          savePreferences({ sounds: { ...sounds, [kind]: event.target.checked } })
        }
      />
    </div>
  );
}

function Sounds() {
  const { sounds, volume } = usePreferences();
  const sample = soundKinds.find((kind) => sounds[kind]);
  const hint = sample ? undefined : "Turn on a sound first";
  return (
    <>
      <SectionTitle title="Sounds">
        Sounds play only when you’re not looking at that bot. Bee Bot stays silent while Do Not
        Disturb is on.
      </SectionTitle>
      {soundKinds.map((kind) => (
        <SoundRow key={kind} kind={kind} />
      ))}
      <Row label="Volume" help={hint}>
        <Segmented
          label="Volume"
          value={volume}
          disabled={!sample}
          options={[
            { value: "quiet", label: "Quiet" },
            { value: "normal", label: "Normal" },
            { value: "loud", label: "Loud" },
          ]}
          onChange={(value) => savePreferences({ volume: value })}
        />
        <button
          type="button"
          className={`${buttonClass} button-outline`}
          disabled={!sample}
          title={hint}
          onClick={() => sample && void playSound(sample)}
        >
          Play test sound
        </button>
      </Row>
    </>
  );
}

export function SettingsPage({ onOpenDrawer }: { onOpenDrawer: () => void }) {
  const [section, setSection] = useState<(typeof sections)[number]["value"]>("appearance");
  // When the settings were last reset, while the toast shows.
  const [resetAt, setResetAt] = useState<number>();

  useEffect(() => {
    if (!resetAt) {
      return undefined;
    }
    const timer = setTimeout(() => setResetAt(undefined), toastMs);
    return () => clearTimeout(timer);
  }, [resetAt]);

  return (
    <section className="relative flex min-w-0 flex-1 flex-col" aria-label="Settings">
      <header className="flex h-14 shrink-0 items-center gap-2 border-b border-edge-subtle px-3 md:px-6">
        <button
          type="button"
          aria-label="Open bot list"
          className="button button-icon md:hidden"
          onClick={onOpenDrawer}
        >
          <PanelLeft {...iconProps} />
        </button>
        <h2 className="text-title-s font-semibold">Settings</h2>
      </header>
      <nav
        aria-label="Settings sections"
        className="flex shrink-0 gap-1 border-b border-edge-subtle px-6 min-[901px]:hidden"
      >
        {sections.map(({ value, label }) => (
          <button
            key={value}
            type="button"
            aria-current={section === value && "page"}
            className="-mb-px border-b-2 border-transparent px-2.5 py-2 text-body-s text-ink-secondary focus-visible:-outline-offset-2 aria-[current=page]:border-brand-fill aria-[current=page]:text-ink"
            onClick={() => setSection(value)}
          >
            {label}
          </button>
        ))}
      </nav>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="flex justify-center gap-8 px-6 pt-6 pb-8">
          <nav
            aria-label="Settings sections"
            className="flex w-[200px] shrink-0 flex-col gap-0.5 max-[900px]:hidden"
          >
            {sections.map(({ value, label, Icon }) => (
              <button
                key={value}
                type="button"
                aria-current={section === value && "page"}
                className="flex h-8 items-center gap-2 rounded-field px-2 text-left text-body-s hover:bg-hover aria-[current=page]:bg-raised"
                onClick={() => setSection(value)}
              >
                <Icon {...iconProps} className="shrink-0 text-ink-secondary" />
                {label}
              </button>
            ))}
          </nav>
          <div className="min-w-0 flex-[0_1_720px] max-[900px]:flex-1">
            {section === "appearance" ? (
              <Appearance
                onReset={() => {
                  savePreferences(defaultSettings);
                  setResetAt(Date.now());
                }}
              />
            ) : (
              <Sounds />
            )}
          </div>
        </div>
      </div>
      <div role="status">
        {resetAt && (
          <div className="menu absolute bottom-8 left-1/2 z-30 flex min-w-[300px] -translate-x-1/2 items-center gap-2 py-2 pr-2 pl-3 text-body-s transition-[opacity,translate] duration-200 starting:translate-y-2 starting:opacity-0">
            <CircleCheck {...iconProps} className="shrink-0 text-success-status" />
            <span className="flex-1">Settings reset to defaults</span>
            <button
              type="button"
              aria-label="Dismiss"
              className="button button-icon button-sm"
              onClick={() => setResetAt(undefined)}
            >
              <X {...iconProps} />
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
