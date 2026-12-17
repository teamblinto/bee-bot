// @vitest-environment jsdom
import type { Connector, Skill, TransferJob, TransferView } from "@beebot/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { postCommand } = vi.hoisted(() => ({ postCommand: vi.fn() }));
vi.mock("../../serverConnection", () => ({ postCommand }));

const { ExportPanel } = await import("./ExportPanel");
const { MovePanel } = await import("./MovePanel");
const { BringInPanel, bringInRow } = await import("./SkillsTools");
const { BackupPanel } = await import("./BackupPanel");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
let host: HTMLElement;

beforeEach(() => {
  postCommand.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const show = (node: ReactNode) => act(() => root.render(node));
const text = () => host.textContent ?? "";
const button = (label: string) =>
  [...host.querySelectorAll("button")].find((each) => each.textContent?.trim() === label);
const click = (label: string) => act(() => button(label)?.click());
const submit = () => act(async () => host.querySelector("form")?.requestSubmit());

function type(input: HTMLInputElement | null | undefined, value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  act(() => {
    set?.call(input, value);
    input?.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const job = (change: Partial<TransferJob>): TransferJob => ({
  id: "job-1",
  kind: "move",
  status: "running",
  phase: "memories",
  done: 60,
  total: 151,
  problem: null,
  result: null,
  ...change,
});

it("asks for matching passwords before a backup, and shows a mismatch only on leaving", async () => {
  const onJob = vi.fn();
  postCommand.mockResolvedValue({ ok: true, body: { jobId: "job-9" } });
  show(
    <ExportPanel
      connected
      job={undefined}
      outcome={undefined}
      desktop
      onJob={onJob}
      onSaveAgain={vi.fn()}
      onShowInFolder={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  const [password, confirm] = host.querySelectorAll("input");
  expect(text()).toContain("Set a password first");
  expect(button("Save backup…")?.disabled).toBe(true);

  type(password, "correct horse");
  type(confirm, "correct hors");
  expect(text()).toContain("The passwords must match");
  expect(text()).not.toContain("The passwords don’t match.");
  act(() => confirm?.dispatchEvent(new FocusEvent("focusout", { bubbles: true })));
  expect(text()).toContain("The passwords don’t match.");

  type(confirm, "correct horse");
  expect(text()).not.toContain("The passwords don’t match.");
  expect(button("Save backup…")?.disabled).toBe(false);
  await submit();
  expect(postCommand).toHaveBeenCalledWith(
    expect.objectContaining({ type: "create-backup", password: "correct horse" }),
  );
  expect(onJob).toHaveBeenCalledWith("job-9");
});

it("shows the saved backup's folder and size, and a full disk with a way out", () => {
  const props = {
    connected: true,
    job: undefined,
    desktop: true,
    onJob: vi.fn(),
    onSaveAgain: vi.fn(),
    onShowInFolder: vi.fn(),
    onClose: vi.fn(),
  };
  show(
    <ExportPanel
      {...props}
      outcome={{
        status: "saved",
        fileName: "b.beebot",
        path: "C:\\Users\\a\\Documents\\b.beebot",
        size: 184 * 1024 * 1024,
      }}
    />,
  );
  expect(text()).toContain("Documents › b.beebot · 184 MB");
  click("Show in folder");
  expect(props.onShowInFolder).toHaveBeenCalledWith("C:\\Users\\a\\Documents\\b.beebot");

  show(<ExportPanel {...props} outcome={{ status: "full", fileName: "b.beebot" }} />);
  expect(text()).toContain("There isn’t enough space on this disk.");
  click("Choose another place");
  expect(props.onSaveAgain).toHaveBeenCalled();
});

const apps: TransferView["botApps"] = [
  {
    id: "openmausbot",
    found: true,
    bots: [{ id: "scout", name: "Scout", lastUsedAt: null }],
  },
  { id: "hermes", found: false, bots: [] },
];

it("moves a bot through app, bot and what comes over", async () => {
  const onJob = vi.fn();
  const props = {
    apps,
    connected: true,
    onJob,
    onClose: vi.fn(),
    onOpenChat: vi.fn(),
  };
  show(<MovePanel {...props} job={undefined} />);
  expect(text()).toContain("Choose an app first");
  expect(text()).toContain("Not found on this computer");
  const radios = host.querySelectorAll<HTMLInputElement>('input[type="radio"]');
  expect(radios[1]?.disabled).toBe(true);
  act(() => radios[0]?.click());
  await submit();
  expect(text()).toContain("Bots in OpenMausBot");

  postCommand.mockResolvedValueOnce({
    ok: true,
    body: {
      name: "Scout",
      arrivesAs: "Scout 2",
      counts: { skills: 12, routines: 3, memories: 48, apps: 0, chats: 86 },
    },
  });
  act(() => host.querySelector<HTMLInputElement>('input[type="radio"]')?.click());
  await submit();
  expect(postCommand).toHaveBeenCalledWith({
    type: "inspect-app-bot",
    app: "openmausbot",
    botId: "scout",
  });
  expect(text()).toContain("Scout comes over with:");
  expect(text()).toContain("This one arrives as Scout 2.");
  const boxes = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
  expect(boxes.map((box) => box.checked)).toEqual([true, true, true, false, true]);
  expect(boxes[3]?.disabled).toBe(true);

  for (const box of boxes.filter((each) => each.checked)) {
    act(() => box.click());
  }
  expect(text()).toContain("Choose what comes over");
  expect(button("Move Scout")?.disabled).toBe(true);
  act(() => boxes[0]?.click());

  postCommand.mockResolvedValueOnce({ ok: true, body: { jobId: "job-1" } });
  await submit();
  expect(postCommand).toHaveBeenLastCalledWith({
    type: "move-app-bot",
    app: "openmausbot",
    botId: "scout",
    include: { skills: true, routines: false, memories: false, apps: false, chats: false },
  });
  expect(onJob).toHaveBeenCalledWith("job-1");

  show(<MovePanel {...props} job={job({})} />);
  expect(text()).toContain("Moving Scout 2");
  expect(text()).toContain("60 of 151");

  show(
    <MovePanel
      {...props}
      job={job({
        status: "done",
        result: {
          kind: "move",
          app: "openmausbot",
          botId: "b1",
          name: "Scout 2",
          counts: { skills: 12, routines: 0, memories: 0, apps: 1, chats: 0 },
          leftOut: [{ kind: "app", name: "Notion sync", reason: "unsupported" }],
        },
      })}
    />,
  );
  expect(text()).toContain("Scout 2 moved from OpenMausBot");
  expect(text()).toContain("12 skills and 1 app came over.");
  expect(text()).toContain(
    "1 app didn’t come over. Notion sync: Bee Bot has no app that matches it yet, so Scout 2’s routines that used it are paused.",
  );
  click("Open Scout 2’s chat");
  expect(props.onOpenChat).toHaveBeenCalledWith("b1");

  show(<MovePanel {...props} job={job({ status: "failed", problem: "unreadable" })} />);
  expect(text()).toContain("Close OpenMausBot and try again.");
  click("Try again");
  expect(onJob).toHaveBeenLastCalledWith(undefined);
});

const found = (names: string[], present = false) =>
  names.map((name) => ({ name, app: "claude" as const, present }));
const view = (change: Partial<TransferView>): TransferView => ({
  local: true,
  botApps: [],
  skills: [],
  tools: [],
  lastBackupAt: null,
  ...change,
});

it("counts what Bring in brings, leaving out what is already here", () => {
  show(
    <BringInPanel
      view={view({
        skills: found(["a", "b", "c"]),
        tools: [{ name: "postgres", app: "codex", present: false }],
      })}
      connected
      job={undefined}
      onJob={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  expect(button("Bring in 4")).toBeDefined();
  expect(text()).toContain("They arrive off until you review them.");
  act(() => host.querySelector<HTMLInputElement>('input[type="checkbox"]')?.click());
  expect(button("Bring in 1")).toBeDefined();
  act(() => host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')[1]?.click());
  expect(text()).toContain("Choose skills or tools");
  expect(button("Bring in 0")?.disabled).toBe(true);

  show(
    <BringInPanel
      view={view({ skills: found(["a"], true), tools: [] })}
      connected
      job={undefined}
      onJob={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  expect(text()).toContain("Already brought in");
});

it("says what the Bring in row offers", () => {
  const skill = { source: "claude" } as Skill;
  const tool = { importedFrom: "claude" } as Connector;
  expect(bringInRow(view({}), [], []).caption).toBe(
    "No skills or tools found in AI apps on this computer",
  );
  expect(bringInRow(view({ skills: found(["a", "b"]) }), [], [])).toEqual({
    caption: "2 skills found in Claude Code",
    action: "panel",
  });
  expect(bringInRow(view({ skills: found(["a", "b", "c"]) }), [skill], [tool])).toEqual({
    caption: "3 new skills in Claude Code · 1 skill and 1 tool brought in",
    action: "skills",
    n: 3,
  });
  expect(bringInRow(view({ skills: found(["a"], true) }), [skill], []).caption).toBe(
    "Up to date · 1 skill brought in",
  );
});

it("says when a backup's password is wrong, and when a newer Bee Bot made it", async () => {
  const file = new File(["x"], "Bee Bot backup.beebot");
  const props = {
    upload: { file, fraction: 1, uploadId: "u1" },
    connected: true,
    job: undefined,
    onJob: vi.fn(),
    onChooseFile: vi.fn(),
    onOpenVault: vi.fn(),
    onClose: vi.fn(),
  };
  show(<BackupPanel {...props} />);
  const password = host.querySelector("input");
  type(password, "nope");
  postCommand.mockResolvedValueOnce({ ok: false, message: "", code: "transfer_wrong_password" });
  await submit();
  expect(text()).toContain("That password doesn’t open this backup.");
  type(password, "nope2");
  expect(text()).not.toContain("That password doesn’t open this backup.");

  postCommand.mockResolvedValueOnce({
    ok: false,
    message: "",
    code: "transfer_newer_version",
    body: { code: "transfer_newer_version", version: "2.3" },
  });
  await submit();
  expect(text()).toContain("This backup was made by a newer Bee Bot (2.3).");
  click("Choose another file");
  expect(props.onChooseFile).toHaveBeenCalled();

  show(
    <BackupPanel
      {...props}
      key="zip"
      upload={{ file: new File(["x"], "notes.zip"), fraction: 0 }}
    />,
  );
  expect(text()).toContain("Bee Bot can’t read notes.zip. Choose a .beebot backup file.");
});
