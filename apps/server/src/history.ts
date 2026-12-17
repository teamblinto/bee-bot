import * as NodeCrypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { z } from "zod";

import type { StoreTx } from "./store.ts";

export type HistoryMessage = { author: "human" | "bot"; body: string; createdAt: string };

// Old chats brought into a bot's DM. Each message gets its event, so open clients see it, and the
// bot's cursors move past all of them, so none counts as new input and nothing wakes.
export function openHistory(db: DatabaseSync, { transaction, emit }: StoreTx) {
  const selectDm = db.prepare("SELECT id FROM rooms WHERE kind = 'dm' AND default_bot_id = ?");
  const insert = db.prepare(
    `INSERT INTO messages (id, room_id, author, body, tools, worked_ms, bot_id, reply_to_id,
       chain_id, hop, mentions, event_seq, created_at)
     VALUES (?, ?, ?, ?, '[]', NULL, ?, NULL, NULL, 0, '[]', ?, ?)`,
  );
  const advance = db.prepare(
    `UPDATE scopes SET acked_event_seq = MAX(acked_event_seq, ?1),
       delivered_event_seq = MAX(delivered_event_seq, ?1) WHERE room_id = ?2 AND bot_id = ?3`,
  );

  return {
    // Oldest first, as given. Returns how many went in.
    importHistory: (botId: string, messages: readonly HistoryMessage[]) =>
      transaction(() => {
        const room = z.object({ id: z.string() }).optional().parse(selectDm.get(botId));
        if (!room) {
          return 0;
        }
        let last = 0;
        for (const { author, body, createdAt } of messages) {
          const message = {
            id: NodeCrypto.randomUUID(),
            roomId: room.id,
            author,
            body,
            tools: [],
            workedMs: null,
            botId: author === "bot" ? botId : null,
            replyToId: null,
            chainId: null,
            hop: 0,
            attachments: [],
            createdAt,
          };
          last = emit({ type: "message.created", message });
          insert.run(message.id, room.id, author, body, message.botId, last, createdAt);
        }
        advance.run(last, room.id, botId);
        return messages.length;
      }),
  };
}
