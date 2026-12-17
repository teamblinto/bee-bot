import { Panel } from "../SettingsParts";

const sections = [
  {
    title: "Typed into the page, never handed over",
    text: "When a bot signs in or fills a form, it names the saved item and points at the field. Bee Bot types the password, card number or address into that field itself. The bot never receives the value as text, so it can’t repeat it, paste it somewhere else or send it to its model provider.",
  },
  {
    title: "Hidden from what it reads back",
    text: "Bee Bot also removes saved values from everything the bot reads afterwards. If the page echoes one back in its text or in a field, the bot sees ••• instead.",
  },
  {
    title: "Only bots that work in a browser box",
    text: "A bot can use the Vault only when it works in a browser box, where it reads the page and nothing else. A bot that sees its whole screen could read a value off a screenshot, and a bot that uses your own computer has a terminal beside the page, so those bots can’t use saved items.",
  },
  {
    title: "You’re asked first",
    text: "Each bot asks you the first time it uses a login or contact info. Always allow stops the questions for that item and bot, and you can take it back in the bot’s Always allowed list. A card asks every time.",
  },
  {
    title: "Kept on this computer",
    text: "Saved items are encrypted on this computer. They aren’t in backups, and Bee Bot never shows a password, card number or security code again, to you or to your bots. Logins from 1Password and Bitwarden stay there: Bee Bot reads one only at the moment a bot uses it.",
  },
];

const limits = [
  "A login works only on its own website and its subdomains, and only over https.",
  "If a site shows a value on screen, for example a page that displays your card number, the bot can read it there like any other text.",
  "Card forms inside a frame, which many payment pages use, can’t be filled. The bot asks you to type those details yourself.",
  "A bot you let use a login can sign in to that site and do anything you could do there. Choose bots as you’d choose who gets a key.",
];

export function LearnMore({ onClose }: { onClose: () => void }) {
  return (
    <Panel title="How the Vault works" onClose={onClose}>
      {sections.map(({ title, text }) => (
        <section key={title} className="flex flex-col gap-1">
          <h4 className="text-body-s font-medium">{title}</h4>
          <p className="text-body-s text-ink-secondary">{text}</p>
        </section>
      ))}
      <section className="flex flex-col gap-1">
        <h4 className="text-body-s font-medium">What it can’t prevent</h4>
        <ul className="flex list-disc flex-col gap-1 pl-5 text-body-s text-ink-secondary">
          {limits.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      </section>
    </Panel>
  );
}
