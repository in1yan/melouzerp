import { NextResponse } from "next/server";
import { z } from "zod";
import { markMessagesRead, mutate, newId, nowISO, readConsistent } from "@/lib/store";
import { handleApiError, parseBody, requireUser, ApiError } from "@/lib/api";
import { notify } from "@/lib/domain";
import type { Message } from "@/lib/types";

type Ctx = { params: Promise<{ id: string }> };

async function assertParticipant(convId: string, userId: string) {
  const conv = await readConsistent(async (read) => {
    const [conv] = await read("conversations", { _id: convId });
    return conv ?? null;
  });
  if (!conv) throw new ApiError(404, "Conversation not found");
  if (!conv.participant_ids.includes(userId)) {
    throw new ApiError(403, "You are not in this conversation");
  }
  return conv;
}

export async function GET(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const user = await requireUser();
    await assertParticipant(id, user.id);
    const messages = await readConsistent(async (read) => {
      const conversationMessages = await read("messages", { conversation_id: id });
      const senderIds = [...new Set(conversationMessages.map((message) => message.sender_id))];
      const senders = senderIds.length ? await read("users", { _id: { $in: senderIds } }) : [];
      const senderById = new Map(senders.map((sender) => [sender.id, sender]));
      return conversationMessages
        .sort((a, b) => a.created_at.localeCompare(b.created_at))
        .map((message) => {
          const sender = senderById.get(message.sender_id);
          return {
            ...message,
            sender: sender
              ? {
                  id: sender.id,
                  name: sender.name,
                  email: sender.email,
                  avatar_color: sender.avatar_color,
                }
              : null,
          };
        });
    });

    const markRead = new URL(req.url).searchParams.get("mark_read") === "1";
    if (markRead && messages.some((message) => !message.read_by.includes(user.id))) {
      await markMessagesRead(id, user.id);
    }
    return NextResponse.json(messages);
  } catch (err) {
    return handleApiError(err);
  }
}

const sendSchema = z.object({ body: z.string().trim().min(1, "Message cannot be empty").max(5000) });

export async function POST(req: Request, ctx: Ctx) {
  try {
    const { id } = await ctx.params;
    const user = await requireUser();
    await assertParticipant(id, user.id);
    const input = await parseBody(req, sendSchema);

    const message = await mutate((db) => {
      const msg: Message = {
        id: newId("msg"),
        conversation_id: id,
        sender_id: user.id,
        body: input.body,
        read_by: [user.id],
        created_at: nowISO(),
      };
      db.messages.push(msg);
      const c = db.conversations.find((x) => x.id === id)!;
      c.updated_at = msg.created_at;
      for (const pid of c.participant_ids) {
        if (pid === user.id) continue;
        notify(db, {
          user_id: pid,
          title: `New message from ${user.name}`,
          message: input.body.slice(0, 140),
          link: "/dashboard",
        });
      }
      return msg;
    });

    return NextResponse.json(
      {
        ...message,
        sender: {
          id: user.id,
          name: user.name,
          email: user.email,
          avatar_color: user.avatar_color,
        },
      },
      { status: 201 }
    );
  } catch (err) {
    return handleApiError(err);
  }
}
