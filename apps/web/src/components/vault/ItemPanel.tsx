import type {
  Bot,
  OpenedVaultItem,
  VaultItem,
  VaultItemInput,
  VaultItemKind,
} from "@beebot/contracts";
import { useState } from "react";

import { postCommand } from "../../serverConnection";
import { cleanHost, isHost } from "../../vaultImport";
import { Panel } from "../SettingsParts";
import {
  BotChecks,
  dangerButton,
  primaryButton,
  SavedSecret,
  secondaryButton,
  SecretField,
  Spinner,
  TextField,
} from "./parts";

export type Opened = OpenedVaultItem["item"];

const nouns = { login: "login", card: "card", contact: "contact info" } satisfies Record<
  VaultItemKind,
  string
>;

const contactFields = [
  ["name", "Name", "Alex Kim"],
  ["email", "Email", "alex@acme.dev"],
  ["phone", "Phone", ""],
  ["company", "Company", ""],
  ["address", "Address", ""],
  ["address2", "Address line 2", ""],
  ["city", "City", ""],
  ["region", "State or region", ""],
  ["postalCode", "Postal code", ""],
  ["country", "Country", ""],
] as const;

type ContactKey = (typeof contactFields)[number][0];

type Form = {
  host: string;
  username: string;
  password: string;
  label: string;
  holder: string;
  expiry: string;
  number: string;
  cvc: string;
  contact: Record<ContactKey, string>;
  botIds: string[];
};

const emptyContact = Object.fromEntries(contactFields.map(([key]) => [key, ""])) as Record<
  ContactKey,
  string
>;

function formOf(opened: Opened | undefined, botIds: string[]): Form {
  return {
    host: opened?.kind === "login" ? opened.host : "",
    username: opened?.kind === "login" ? opened.username : "",
    password: "",
    label: opened?.kind === "card" ? opened.label : "",
    holder: opened?.kind === "card" ? opened.holder : "",
    expiry: opened?.kind === "card" ? opened.expiry : "",
    number: "",
    cvc: "",
    contact:
      opened?.kind === "contact"
        ? (Object.fromEntries(contactFields.map(([key]) => [key, opened[key]])) as Record<
            ContactKey,
            string
          >)
        : emptyContact,
    botIds,
  };
}

type Errors = Partial<Record<"host" | "password" | "number" | "expiry" | "cvc" | "name", string>>;

const digits = (text: string) => text.replace(/[\s-]/g, "");

// The check digit every card number carries, so a typo is caught here and not on the shop's page.
export function luhn(number: string) {
  let sum = 0;
  for (let index = 0; index < number.length; index += 1) {
    let digit = Number(number[number.length - 1 - index]);
    if (index % 2 === 1) {
      digit *= 2;
      if (digit > 9) {
        digit -= 9;
      }
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

// "8/27", "08 / 2027" and "0827" become "08/27". Null when it isn't a month and year.
export function cleanExpiry(text: string) {
  const match = /^(\d{1,2})\s*\/?\s*(\d{2}|\d{4})$/.exec(text.trim());
  const month = Number(match?.[1]);
  if (!match?.[2] || month < 1 || month > 12) {
    return null;
  }
  return `${String(month).padStart(2, "0")}/${match[2].slice(-2)}`;
}

export function validate(
  kind: VaultItemKind,
  form: Form,
  {
    itemId,
    replace,
    items,
  }: { itemId?: string | undefined; replace: Set<string>; items: VaultItem[] },
): Errors {
  const errors: Errors = {};
  const isNew = !itemId;
  if (kind === "login") {
    const host = cleanHost(form.host);
    if (!host) {
      errors.host = "Add the website this login is for.";
    } else if (!isHost(host)) {
      errors.host = `That isn’t a web address. Try ${host.replace(/[^a-z0-9-]/g, "") || "example"}.com.`;
    } else if (
      items.some(
        (item) =>
          item.kind === "login" &&
          item.id !== itemId &&
          item.title === host &&
          item.detail.toLowerCase() === form.username.trim().toLowerCase(),
      )
    ) {
      errors.host = "You already have this login. Edit it instead.";
    }
    if ((isNew || replace.has("password")) && !form.password) {
      errors.password = "Add the password.";
    }
  }
  if (kind === "card") {
    if (isNew || replace.has("number")) {
      const number = digits(form.number);
      if (!number) {
        errors.number = "Add the card number.";
      } else if (!/^\d{12,19}$/.test(number) || !luhn(number)) {
        errors.number = "That isn’t a card number. Check the digits.";
      }
    }
    if (!form.expiry.trim()) {
      errors.expiry = "Add the expiry date.";
    } else if (!cleanExpiry(form.expiry)) {
      errors.expiry = "Use the month and year, like 08/27.";
    }
    if ((isNew || replace.has("cvc")) && form.cvc && !/^\d{3,4}$/.test(form.cvc.trim())) {
      errors.cvc = "The security code is 3 or 4 digits.";
    }
  }
  if (kind === "contact" && !form.contact.name.trim()) {
    errors.name = "Add a name.";
  }
  return errors;
}

function inputOf(kind: VaultItemKind, form: Form, isNew: boolean, replace: Set<string>) {
  const send = (what: string) => isNew || replace.has(what);
  const item: VaultItemInput =
    kind === "login"
      ? {
          kind,
          host: cleanHost(form.host),
          username: form.username.trim(),
          ...(send("password") && { password: form.password }),
        }
      : kind === "card"
        ? {
            kind,
            label: form.label.trim(),
            holder: form.holder.trim(),
            expiry: cleanExpiry(form.expiry) ?? form.expiry,
            ...(send("number") && { number: digits(form.number) }),
            ...(send("cvc") && { cvc: form.cvc.trim() }),
          }
        : { kind, ...form.contact };
  return item;
}

const refusals: Record<string, keyof Errors | undefined> = {
  duplicate_item: "host",
  password_required: "password",
  bad_host: "host",
};

export function ItemPanel({
  kind,
  item,
  opened,
  items,
  bots,
  onClose,
  onSaved,
  onDelete,
}: {
  kind: VaultItemKind;
  // Missing for a new one.
  item?: VaultItem | undefined;
  opened?: Opened | undefined;
  items: VaultItem[];
  bots: Bot[];
  onClose: () => void;
  // `toast` says what was saved.
  onSaved: (toast: string, itemId: string | undefined) => void;
  onDelete: (item: VaultItem) => void;
}) {
  const [initial] = useState(() => formOf(opened, item?.botIds ?? []));
  const [form, setForm] = useState(initial);
  const [replace, setReplace] = useState(new Set<string>());
  const [errors, setErrors] = useState<Errors>({});
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  const isNew = !item;
  const noun = nouns[kind];
  const dirty = JSON.stringify(form) !== JSON.stringify(initial) || replace.size > 0;
  const edit = (change: Partial<Form>) => setForm({ ...form, ...change });
  const doReplace = (what: string) => {
    setReplace(new Set([...replace, what]));
    requestAnimationFrame(() =>
      document.querySelector<HTMLElement>(`form[role="dialog"] [data-field="${what}"]`)?.focus(),
    );
  };
  const savedHelp = "Saved. It’s never shown again, to you or to your bots.";

  async function save() {
    const changedHost =
      kind === "login" &&
      !isNew &&
      cleanHost(form.host) !== initial.host &&
      !replace.has("password");
    const nextReplace = changedHost ? new Set([...replace, "password"]) : replace;
    const found = validate(kind, form, { itemId: item?.id, replace: nextReplace, items });
    if (changedHost && !found.password) {
      found.password = "A new website needs the password again.";
    }
    setReplace(nextReplace);
    setErrors(found);
    setProblem(undefined);
    if (Object.keys(found).length > 0) {
      // The first bad field, in the order the panel shows them.
      requestAnimationFrame(() =>
        document.querySelector<HTMLElement>('form[role="dialog"] [aria-invalid="true"]')?.focus(),
      );
      return;
    }
    setBusy(true);
    const input = inputOf(kind, form, isNew, nextReplace);
    const result = await postCommand({
      type: "save-vault-item",
      ...(item && { itemId: item.id }),
      item: input,
      botIds: bots.filter((bot) => form.botIds.includes(bot.id)).map((bot) => bot.id),
    });
    setBusy(false);
    if (result.ok) {
      onSaved(
        input.kind === "login"
          ? `${input.host} login saved`
          : `${input.kind === "card" ? input.label || "Card" : input.name} saved`,
        item?.id,
      );
      return;
    }
    const field = refusals[result.code ?? ""];
    if (field && kind === "login") {
      setErrors({
        [field]:
          result.code === "duplicate_item"
            ? "You already have this login. Edit it instead."
            : result.code === "bad_host"
              ? "That isn’t a web address. Try github.com."
              : "Add the password.",
      });
    } else if (result.code === "duplicate_item") {
      setProblem(`You already have this ${noun}. Edit it instead.`);
    } else {
      setProblem(result.message);
    }
  }

  return (
    <Panel
      title={isNew ? `New ${noun}` : (item?.title ?? "")}
      start={
        item && (
          <button type="button" className={dangerButton} onClick={() => onDelete(item)}>
            Delete {noun}
          </button>
        )
      }
      status={
        problem ? <span className="text-danger">{problem}</span> : dirty ? "Unsaved changes" : ""
      }
      footer={
        <>
          <button type="button" className={secondaryButton} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className={primaryButton} disabled={busy}>
            {busy && <Spinner />}
            {isNew ? `Save ${noun}` : "Save changes"}
          </button>
        </>
      }
      onClose={onClose}
      onSubmit={() => void save()}
    >
      {kind === "login" && (
        <>
          <TextField
            label="Website"
            placeholder="github.com"
            help="Bots use this login only on this site."
            value={form.host}
            error={errors.host}
            autoFocus
            onChange={(host) => edit({ host })}
          />
          <TextField
            label="Username or email"
            placeholder="alex@acme.dev"
            value={form.username}
            onChange={(username) => edit({ username })}
          />
          {isNew || replace.has("password") ? (
            <SecretField
              label="Password"
              noun="password"
              help="Once you save, the password is never shown again, to you or to your bots."
              field="password"
              value={form.password}
              error={errors.password}
              onChange={(password) => edit({ password })}
            />
          ) : (
            <SavedSecret
              label="Password"
              shown="••••••••••••••"
              help={savedHelp}
              replaceLabel="Replace password"
              onReplace={() => doReplace("password")}
            />
          )}
        </>
      )}
      {kind === "card" && (
        <>
          {isNew || replace.has("number") ? (
            <SecretField
              label="Card number"
              noun="card number"
              field="number"
              inputMode="numeric"
              help="Once you save, the number is never shown again, to you or to your bots."
              value={form.number}
              error={errors.number}
              autoFocus={isNew}
              onChange={(number) => edit({ number })}
            />
          ) : (
            <SavedSecret
              label="Card number"
              shown={`•••• ${opened?.kind === "card" ? opened.last4 : ""}`}
              help={savedHelp}
              replaceLabel="Replace number"
              onReplace={() => doReplace("number")}
            />
          )}
          <div className="grid grid-cols-2 gap-3">
            <TextField
              label="Expiry"
              placeholder="MM/YY"
              inputMode="numeric"
              maxLength={9}
              value={form.expiry}
              error={errors.expiry}
              onChange={(expiry) => edit({ expiry })}
            />
            {isNew || replace.has("cvc") || (opened?.kind === "card" && !opened.hasCvc) ? (
              <SecretField
                label="Security code"
                noun="security code"
                field="cvc"
                inputMode="numeric"
                value={form.cvc}
                error={errors.cvc}
                onChange={(cvc) => {
                  edit({ cvc });
                  if (!isNew) {
                    setReplace(new Set([...replace, "cvc"]));
                  }
                }}
              />
            ) : (
              <SavedSecret
                label="Security code"
                shown="•••"
                help="Saved."
                replaceLabel="Replace code"
                onReplace={() => doReplace("cvc")}
              />
            )}
          </div>
          <TextField
            label="Name on card"
            placeholder="Alex Kim"
            value={form.holder}
            onChange={(holder) => edit({ holder })}
          />
          <TextField
            label="Card name"
            placeholder="Work Visa"
            help="Optional. Without one, the card is named after its brand."
            value={form.label}
            onChange={(label) => edit({ label })}
          />
        </>
      )}
      {kind === "contact" &&
        contactFields.map(([key, label, placeholder]) => (
          <TextField
            key={key}
            label={label}
            placeholder={placeholder}
            value={form.contact[key]}
            error={key === "name" ? errors.name : undefined}
            autoFocus={key === "name"}
            onChange={(value) => edit({ contact: { ...form.contact, [key]: value } })}
          />
        ))}
      <BotChecks
        bots={bots}
        caption={
          kind === "card"
            ? "Each bot asks you every time it uses this card."
            : `Each bot asks you the first time it uses this ${noun}.`
        }
        value={form.botIds}
        onChange={(botIds) => edit({ botIds })}
      />
    </Panel>
  );
}
