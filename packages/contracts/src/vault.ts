import { z } from "zod";

// What the owner keeps for bots to type into webpages. Nothing here ever carries a password, a
// card number, a CVC or a token back to a client.
export const VaultItemKind = z.enum(["login", "card", "contact"]);
export type VaultItemKind = z.infer<typeof VaultItemKind>;

export const VaultItem = z.object({
  id: z.string(),
  kind: VaultItemKind,
  // A login's website host, a card's name, or a contact's name.
  title: z.string(),
  // A login's username, "Visa •••• 4242", or a contact's email. Empty when there is none.
  detail: z.string(),
  botIds: z.array(z.string()),
  lastUsedAt: z.string().nullable(),
  lastUsedBotId: z.string().nullable(),
  createdAt: z.string(),
});
export type VaultItem = z.infer<typeof VaultItem>;

const Text = z.string().trim().max(500);
const Password = z.string().min(1).max(4096);
export const VaultHost = z.string().trim().toLowerCase().min(1).max(253);

export const VaultLogin = z.object({
  kind: z.literal("login"),
  host: VaultHost,
  username: Text,
  // Missing keeps the saved one, which a changed host doesn't allow.
  password: Password.optional(),
});
export const VaultCard = z.object({
  kind: z.literal("card"),
  // Empty names it after its brand.
  label: Text,
  holder: Text,
  // `MM/YY`.
  expiry: z.string().regex(/^(0[1-9]|1[0-2])\/\d{2}$/),
  // Digits only. Missing keeps the saved one, as for the CVC, where "" clears it.
  number: z
    .string()
    .regex(/^\d{12,19}$/)
    .optional(),
  cvc: z
    .string()
    .regex(/^(\d{3,4})?$/)
    .optional(),
});
export const VaultContact = z.object({
  kind: z.literal("contact"),
  name: Text.min(1),
  email: Text,
  phone: Text,
  company: Text,
  address: Text,
  address2: Text,
  city: Text,
  region: Text,
  postalCode: Text,
  country: Text,
});
export const VaultItemInput = z.discriminatedUnion("kind", [VaultLogin, VaultCard, VaultContact]);
export type VaultItemInput = z.infer<typeof VaultItemInput>;

// `open-vault-item` answers this, to fill the edit form: the item without its secrets.
export const OpenedVaultItem = z.object({
  item: z.discriminatedUnion("kind", [
    VaultLogin.omit({ password: true }),
    VaultCard.omit({ number: true, cvc: true }).extend({ last4: z.string(), hasCvc: z.boolean() }),
    VaultContact,
  ]),
});
export type OpenedVaultItem = z.infer<typeof OpenedVaultItem>;

export const PasswordManagerId = z.enum(["1password", "bitwarden", "bitwarden-secrets"]);
export type PasswordManagerId = z.infer<typeof PasswordManagerId>;

export const PasswordManagerVault = z.object({ id: z.string(), name: z.string() });

export const PasswordManagerProblem = z.enum([
  // Its command line app isn't on this computer.
  "not_installed",
  // 1Password is there, but "Integrate with 1Password CLI" is off, or no account is signed in.
  "not_set_up",
  "denied",
  "timed_out",
  "bad_credentials",
  "unreachable",
  "failed",
]);
export type PasswordManagerProblem = z.infer<typeof PasswordManagerProblem>;

export const PasswordManager = z.object({
  id: PasswordManagerId,
  // Whether this server can use it: the first two need the owner's own computer.
  supported: z.boolean(),
  status: z.enum(["off", "connected", "locked"]),
  account: z.string().nullable(),
  // Every vault it offered when last opened, and the ones the owner ticked. Secrets Manager has
  // none.
  vaults: z.array(PasswordManagerVault),
  vaultIds: z.array(z.string()),
  botIds: z.array(z.string()),
});
export type PasswordManager = z.infer<typeof PasswordManager>;

// A bot that uses an item without asking. `itemId` may name a password manager's item.
export const VaultAllowed = z.object({
  botId: z.string(),
  itemId: z.string(),
  title: z.string(),
  detail: z.string(),
});
export type VaultAllowed = z.infer<typeof VaultAllowed>;

// Served at `GET /vault`. A `vault-changed` server message says to read it again.
export const VaultView = z.object({
  items: z.array(VaultItem),
  managers: z.array(PasswordManager),
  allowed: z.array(VaultAllowed),
});
export type VaultView = z.infer<typeof VaultView>;

// `start-password-manager` answers this once the owner approved it or the credentials worked. It is
// kept in memory until `save-password-manager`. A refusal is 409 `{ code: "pm_<problem>" }`.
export const StartedPasswordManager = z.object({
  account: z.string().nullable(),
  vaults: z.array(PasswordManagerVault),
});
export type StartedPasswordManager = z.infer<typeof StartedPasswordManager>;

// Never trimmed: a master password may start or end with a space.
const Credential = z.string().min(1).max(8192);
const BotIds = z.array(z.uuid()).max(1000);
export const maxImportedLogins = 200;

export const vaultCommands = [
  // Refusals: `duplicate_item`, `password_required`, `bad_host`, `unknown_item`, `unknown_bot`.
  z.object({
    type: z.literal("save-vault-item"),
    // Missing adds one.
    itemId: z.uuid().optional(),
    item: VaultItemInput,
    botIds: BotIds,
  }),
  z.object({ type: z.literal("open-vault-item"), itemId: z.uuid() }),
  z.object({ type: z.literal("delete-vault-item"), itemId: z.uuid() }),
  // One part of an import, all or nothing. No bot gets them. Answers `{ added, skipped }`.
  z.object({
    type: z.literal("import-vault-logins"),
    logins: z
      .array(z.object({ host: VaultHost, username: Text, password: Password }))
      .min(1)
      .max(maxImportedLogins),
  }),
  z.object({ type: z.literal("forget-vault-allow"), botId: z.uuid(), itemId: z.string().max(300) }),
  z.object({
    type: z.literal("start-password-manager"),
    manager: PasswordManagerId,
    // Bitwarden only: a personal API key, used once, and the master password, never stored.
    serverUrl: z.url().max(300).optional(),
    clientId: Credential.optional(),
    clientSecret: Credential.optional(),
    masterPassword: Credential.optional(),
    // Secrets Manager only.
    token: Credential.optional(),
  }),
  z.object({ type: z.literal("cancel-password-manager"), manager: PasswordManagerId }),
  z.object({
    type: z.literal("save-password-manager"),
    manager: PasswordManagerId,
    vaultIds: z.array(z.string().max(200)).max(500),
    botIds: BotIds,
  }),
  z.object({
    type: z.literal("unlock-password-manager"),
    manager: PasswordManagerId,
    masterPassword: Credential.optional(),
  }),
  z.object({ type: z.literal("disconnect-password-manager"), manager: PasswordManagerId }),
] as const;
