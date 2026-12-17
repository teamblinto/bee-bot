import type { ChatState } from "@beebot/contracts";

import { waitingItems } from "./needsYou";
import { getPreferences, type Preferences, type SoundKind } from "./preferences";
import { getConnectionState, subscribeToConnection } from "./serverConnection";

// Most urgent first: when several things happen at once, only the first enabled one plays.
export const soundKinds = ["waiting", "failed", "finished"] as const satisfies SoundKind[];

// Each note is [frequency in Hz, start in seconds].
const tunes: Record<SoundKind, [number, number][]> = {
  waiting: [
    [659, 0],
    [880, 0.14],
  ],
  failed: [
    [392, 0],
    [294, 0.16],
  ],
  finished: [[784, 0]],
};
const noteSeconds = 0.35;
const peaks: Record<Preferences["volume"], number> = { quiet: 0.05, normal: 0.15, loud: 0.4 };
const startTimeoutMs = 1000;

export async function playSound(kind: SoundKind) {
  const context = new AudioContext();
  // A browser holds audio back until the owner has clicked something. Late is worse than never.
  const started = await Promise.race([
    context.resume().then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), startTimeoutMs)),
  ]);
  if (!started) {
    await context.close();
    return;
  }
  const peak = peaks[getPreferences().volume];
  const notes = tunes[kind].map(([frequency, offset]) => {
    const start = context.currentTime + offset;
    const note = new OscillatorNode(context, { type: "triangle", frequency });
    const envelope = new GainNode(context, { gain: 0 });
    envelope.gain.setValueAtTime(0, start);
    envelope.gain.linearRampToValueAtTime(peak, start + 0.01);
    envelope.gain.exponentialRampToValueAtTime(0.0001, start + noteSeconds);
    note.connect(envelope).connect(context.destination);
    note.start(start);
    note.stop(start + noteSeconds);
    return note;
  });
  notes.at(-1)?.addEventListener("ended", () => void context.close());
}

type SoundEvent = { kind: SoundKind; botId: string };

// What happened between two states that the owner may want to hear about.
export function soundEvents(before: ChatState, after: ChatState): SoundEvent[] {
  const known = new Set(waitingItems(before).map(({ id }) => id));
  const waiting = waitingItems(after)
    .filter(({ id }) => !known.has(id))
    .map(({ botId }) => ({ kind: "waiting" as const, botId }));
  const ended = after.runs.filter(
    ({ id, status }) => !before.runs.some((run) => run.id === id && run.status === status),
  );
  return [
    ...waiting,
    ...ended
      .filter(({ status }) => status === "Failed")
      .map(({ botId }) => ({ kind: "failed" as const, botId })),
    ...ended
      .filter(({ status }) => status === "Completed")
      .map(({ botId }) => ({ kind: "finished" as const, botId })),
  ];
}

export const soundToPlay = (
  events: SoundEvent[],
  sounds: Preferences["sounds"],
  lookingAt: string | undefined,
) =>
  soundKinds.find(
    (kind) =>
      sounds[kind] && events.some((event) => event.kind === kind && event.botId !== lookingAt),
  );

let viewedBot: string | undefined;

// Returns the cleanup for an effect.
export function setViewedBot(botId: string) {
  viewedBot = botId;
  return () => {
    viewedBot = undefined;
  };
}

async function playUnlessSilenced(kind: SoundKind) {
  if (!(await window.beeDesktop?.doNotDisturb?.())) {
    await playSound(kind);
  }
}

export function startSounds() {
  let previous = getConnectionState();
  subscribeToConnection(() => {
    const before = previous;
    previous = getConnectionState();
    // The first snapshot is history, not news.
    if (!before.loaded || before.chat === previous.chat) {
      return;
    }
    const kind = soundToPlay(
      soundEvents(before.chat, previous.chat),
      getPreferences().sounds,
      document.hasFocus() ? viewedBot : undefined,
    );
    if (kind) {
      playUnlessSilenced(kind).catch((error) => console.error("Could not play a sound:", error));
    }
  });
}
