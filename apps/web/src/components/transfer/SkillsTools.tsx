import {
  type AiAppId,
  type Bot,
  type Connector,
  type Skill,
  skillUsable,
  type TransferJob,
  type TransferView,
} from "@beebot/contracts";
import { FileText, KeyRound } from "lucide-react";
import { useState } from "react";

import { postCommand } from "../../serverConnection";
import { showToast } from "../../toast";
import { captionClass, Line, Panel, Problem, Section } from "../SettingsParts";
import { RowMenu } from "../SidePanel";
import { switchClass } from "../ui";
import {
  aiAppNames,
  andList,
  CheckRow,
  Checks,
  CloseButton,
  count,
  primaryButton,
  Running,
  secondaryButton,
  startedJobs,
  textClass,
} from "./parts";

export const appsOf = (items: { app: AiAppId }[]) =>
  andList([...new Set(items.map(({ app }) => aiAppNames[app]))]);

export const importedSkills = (skills: Skill[]) =>
  skills.filter(({ source }) => source === "claude" || source === "codex");

export const importedTools = (connectors: Connector[]) =>
  connectors.filter(({ importedFrom }) => importedFrom !== null);

const skillApp = (skill: Skill): AiAppId => (skill.source === "codex" ? "codex" : "claude");

export async function startBringIn(skills: boolean, tools: boolean) {
  const result = await postCommand({ type: "bring-in", skills, tools });
  const jobId =
    result.ok && result.body && typeof result.body === "object" && "jobId" in result.body
      ? String(result.body.jobId)
      : undefined;
  if (jobId) {
    startedJobs.set(jobId, "");
    return { jobId };
  }
  return { error: result.ok ? "That didn’t start. Try again." : result.message };
}

export function BringInPanel({
  view,
  connected,
  job,
  onJob,
  onClose,
}: {
  view: TransferView;
  connected: boolean;
  job: TransferJob | undefined;
  onJob: (jobId: string | undefined) => void;
  onClose: () => void;
}) {
  const newSkills = view.skills.filter(({ present }) => !present);
  const newTools = view.tools.filter(({ present }) => !present);
  const [pick, setPick] = useState({ skills: newSkills.length > 0, tools: newTools.length > 0 });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const title = "Bring in skills and tools";

  if (job?.status === "running") {
    return (
      <Panel title={title} footer={<CloseButton onClose={onClose} />} onClose={onClose}>
        <Running
          title="Bringing in skills and tools"
          label={`Copying ${job.phase === "tools" ? "tools" : "skills"}`}
          amount={`${job.done} of ${job.total}`}
          done={job.done}
          total={job.total}
          note="You can close this panel. Bringing in carries on and tells you when it’s done."
        />
      </Panel>
    );
  }

  const n = (pick.skills ? newSkills.length : 0) + (pick.tools ? newTools.length : 0);
  const failed = job?.status === "failed";
  return (
    <Panel
      title={title}
      status={n === 0 ? "Choose skills or tools" : undefined}
      footer={
        <>
          <CloseButton label="Cancel" onClose={onClose} />
          <button type="submit" className={primaryButton} disabled={n === 0 || busy || !connected}>
            Bring in {n}
          </button>
        </>
      }
      onClose={onClose}
      onSubmit={async () => {
        setBusy(true);
        setError(undefined);
        const started = await startBringIn(pick.skills, pick.tools);
        setBusy(false);
        if ("error" in started) {
          setError(started.error);
        } else {
          onJob(started.jobId);
        }
      }}
    >
      <Checks legend="Found in AI apps on this computer">
        <CheckRow
          title={`Skills · ${newSkills.length || view.skills.length}`}
          caption={
            newSkills.length === 0
              ? "Already brought in"
              : `From ${appsOf(newSkills)}. Instructions your bots can follow. They arrive off until you review them.`
          }
          checked={pick.skills}
          disabled={newSkills.length === 0}
          onChange={(skills) => setPick({ ...pick, skills })}
        />
        <CheckRow
          title={`Tools · ${newTools.length || view.tools.length}`}
          caption={
            newTools.length === 0
              ? "Already brought in"
              : `${andList(newTools.map(({ name, app }) => `${name} from ${aiAppNames[app]}`))}. They let a bot act outside Bee Bot, so they arrive switched off. You choose which bots can use each one.`
          }
          checked={pick.tools}
          disabled={newTools.length === 0}
          onChange={(tools) => setPick({ ...pick, tools })}
        />
      </Checks>
      {failed && !error && (
        <Problem text="Bee Bot couldn’t bring them in. Try again. Anything already brought in stays." />
      )}
      {error && <Problem text={error} />}
    </Panel>
  );
}

// The "Skills and tools" row of Bring in, once the page has looked.
export function bringInRow(view: TransferView, skills: Skill[], connectors: Connector[]) {
  const newSkills = view.skills.filter(({ present }) => !present);
  const newTools = view.tools.filter(({ present }) => !present);
  const skillsIn = importedSkills(skills).length;
  const toolsIn = importedTools(connectors).length;
  const found = [
    newSkills.length > 0 ? count(newSkills.length, "skill", "skills") : "",
    newTools.length > 0 ? count(newTools.length, "tool", "tools") : "",
  ].filter(Boolean);
  if (skillsIn + toolsIn === 0) {
    return found.length === 0
      ? ({
          caption: "No skills or tools found in AI apps on this computer",
          action: "look",
        } as const)
      : ({
          caption: `${andList(found)} found in ${appsOf([...newSkills, ...newTools])}`,
          action: "panel",
        } as const);
  }
  const brought = `${andList(
    [
      skillsIn > 0 ? count(skillsIn, "skill", "skills") : "",
      toolsIn > 0 ? count(toolsIn, "tool", "tools") : "",
    ].filter(Boolean),
  )} brought in`;
  if (newSkills.length > 0 && newTools.length === 0) {
    return {
      caption: `${count(newSkills.length, "new skill", "new skills")} in ${appsOf(newSkills)} · ${brought}`,
      action: "skills",
      n: newSkills.length,
    } as const;
  }
  if (found.length > 0) {
    return { caption: `${andList(found)} found · ${brought}`, action: "panel" } as const;
  }
  return { caption: `Up to date · ${brought}`, action: "look" } as const;
}

export function bringInToast({ skills, tools }: { skills: number; tools: number }) {
  const parts = [
    skills > 0 ? count(skills, "skill", "skills") : "",
    tools > 0 ? count(tools, "tool", "tools") : "",
  ].filter(Boolean);
  return parts.length === 0
    ? "Nothing new to bring in"
    : `${andList(parts)} brought in${tools > 0 ? " · tools are off" : ""}`;
}

const botNames = (bots: Bot[], ids: string[]) =>
  bots.filter(({ id }) => ids.includes(id)).map(({ name }) => name);

function toolLine(tool: Connector, bots: Bot[]) {
  const names = botNames(
    bots,
    tool.grants.map(({ botId }) => botId),
  );
  const from = `Tool · from ${tool.importedFrom ? aiAppNames[tool.importedFrom] : "an AI app"}`;
  return `${from} · ${tool.enabled && names.length > 0 ? `${andList(names)} can use it` : "no bot can use it yet"}`;
}

function skillsCaption(skills: Skill[]) {
  const off = skills.filter((skill) => !skillUsable(skill) || skill.botIds.length === 0).length;
  const from = `From ${appsOf(skills.map((skill) => ({ app: skillApp(skill) })))}`;
  return off === 0
    ? `${from} · reviewed and on`
    : `${from} · ${off === skills.length ? "off" : `${off} off`} until you review them`;
}

// After a bring in: what came, with a switch per tool.
export function SkillsAndTools({
  skills,
  tools,
  bots,
  connected,
  onView,
  onChooseBots,
}: {
  skills: Skill[];
  tools: Connector[];
  bots: Bot[];
  connected: boolean;
  onView: () => void;
  onChooseBots: (tool: Connector) => void;
}) {
  const [error, setError] = useState<string>();
  if (skills.length + tools.length === 0) {
    return null;
  }

  async function switchOff(tool: Connector) {
    setError(undefined);
    const result = await postCommand({
      type: "set-connector-enabled",
      connectorId: tool.id,
      enabled: false,
      botIds: [],
    });
    if (result.ok) {
      showToast(`${tool.name} switched off · no bot can use it`);
    } else {
      setError(result.message);
    }
  }

  return (
    <Section title="Skills and tools">
      {skills.length > 0 && (
        <Line
          icon={FileText}
          title={count(skills.length, "skill", "skills")}
          caption={skillsCaption(skills)}
        >
          <button type="button" className={secondaryButton} disabled={!connected} onClick={onView}>
            View
          </button>
        </Line>
      )}
      {tools.map((tool) => (
        <Line key={tool.id} icon={KeyRound} title={tool.name} caption={toolLine(tool, bots)}>
          {tool.enabled && (
            <RowMenu
              label={`More for ${tool.name}`}
              items={[
                { label: "Change bots", disabled: !connected, onSelect: () => onChooseBots(tool) },
              ]}
            />
          )}
          <input
            type="checkbox"
            role="switch"
            aria-label={tool.name}
            className={`${switchClass} disabled:cursor-not-allowed disabled:bg-disabled`}
            checked={tool.enabled}
            disabled={!connected}
            onChange={() => (tool.enabled ? void switchOff(tool) : onChooseBots(tool))}
          />
        </Line>
      ))}
      {error && (
        <div className="pt-3">
          <Problem text={error} />
        </div>
      )}
    </Section>
  );
}

export function ToolBotsPanel({
  tool,
  bots,
  connected,
  onClose,
}: {
  tool: Connector;
  bots: Bot[];
  connected: boolean;
  onClose: () => void;
}) {
  const [chosen, setChosen] = useState(() =>
    tool.enabled ? tool.grants.map(({ botId }) => botId) : [],
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const live = bots.filter(({ archivedAt }) => archivedAt === null);
  const picked = live.filter(({ id }) => chosen.includes(id));
  const from = tool.importedFrom ? aiAppNames[tool.importedFrom] : "an AI app";
  const what = tool.transport === "http" ? tool.url : [tool.command, ...tool.args].join(" ");

  return (
    <Panel
      title={`Choose bots for ${tool.name}`}
      status={picked.length === 0 ? "Choose at least one bot" : undefined}
      footer={
        <>
          <CloseButton label="Cancel" onClose={onClose} />
          <button
            type="submit"
            className={primaryButton}
            disabled={picked.length === 0 || busy || !connected}
          >
            {tool.enabled ? "Save" : "Switch on"}
          </button>
        </>
      }
      onClose={onClose}
      onSubmit={async () => {
        setBusy(true);
        setError(undefined);
        const result = await postCommand({
          type: "set-connector-enabled",
          connectorId: tool.id,
          enabled: true,
          botIds: picked.map(({ id }) => id),
        });
        setBusy(false);
        if (!result.ok) {
          setError(result.message);
          return;
        }
        showToast(
          `${tool.name} ${tool.enabled ? "is now" : "switched on"} for ${andList(picked.map(({ name }) => name))}`,
        );
        onClose();
      }}
    >
      <p className={textClass}>
        {tool.name} can act outside Bee Bot for the bots you tick. They still ask you before
        anything you haven’t allowed.
      </p>
      <Checks legend={`Bots that can use ${tool.name}`}>
        {live.map((bot) => (
          <CheckRow
            key={bot.id}
            title={bot.name}
            checked={chosen.includes(bot.id)}
            onChange={(on) =>
              setChosen(on ? [...chosen, bot.id] : chosen.filter((id) => id !== bot.id))
            }
          />
        ))}
      </Checks>
      <p className={`${captionClass} break-words`}>
        MCP server{what ? ` · ${what}` : ""} · from {from}
      </p>
      {error && <Problem text={error} />}
    </Panel>
  );
}

export function SkillsListPanel({ skills, onClose }: { skills: Skill[]; onClose: () => void }) {
  return (
    <Panel
      title={`Skills from ${appsOf(skills.map((skill) => ({ app: skillApp(skill) })))}`}
      footer={<CloseButton onClose={onClose} />}
      onClose={onClose}
    >
      <p className={textClass}>
        They arrive off. Review a skill and turn it on for a bot in that bot’s Skills.
      </p>
      <ul className="flex flex-col">
        {skills.map((skill) => {
          const usable = skillUsable(skill);
          return (
            <li key={skill.name} className="border-b border-edge-subtle py-3">
              <p className="text-body-s font-medium break-words">{skill.name}</p>
              <p className={`${captionClass} break-words`}>{skill.description}</p>
              <p className={captionClass}>
                {aiAppNames[skillApp(skill)]} ·{" "}
                {!usable
                  ? "not reviewed yet"
                  : skill.botIds.length === 0
                    ? "reviewed, on for no bot"
                    : `on for ${count(skill.botIds.length, "bot", "bots")}`}
              </p>
            </li>
          );
        })}
      </ul>
    </Panel>
  );
}
