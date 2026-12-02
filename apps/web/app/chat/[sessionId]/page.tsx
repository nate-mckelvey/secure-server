// /chat/[sessionId] — single chat session view.
//
// Server Component. Loads the session (ownership-checked), loads its
// messages oldest-first, and renders the message list + input.

import Link from 'next/link';
import { notFound } from 'next/navigation';

import { requireChatUser } from '@/lib/chat/require-chat-user';
import { db, chatSessions, chatMessages, eq, and, asc } from '@client/db';
import { Container, Stack, Text } from '@client/ui';

import { MessageList } from '../../../components/chat/MessageList';
import { ChatSurface } from '../../../components/chat/ChatSurface';
import { SessionTitleEditor } from '../../../components/chat/SessionTitleEditor';
import { sendMessage } from '../actions';

export const dynamic = 'force-dynamic';

interface PageProps {
  params: Promise<{ sessionId: string }>;
}

export default async function ChatSessionPage({ params }: PageProps) {
  const { sessionId: sessionIdRaw } = await params;
  const sessionId = Number(sessionIdRaw);
  if (!Number.isFinite(sessionId)) notFound();

  // requireChatUser = requireSignedInUser (auth, soft-delete, S93 force-reauth)
  // + the per-role chat switch in client.config.json (404 when off).
  const user = await requireChatUser(`/chat/${sessionId}`);
  const userId = user.id;

  const sessionRows = await db
    .select()
    .from(chatSessions)
    .where(and(eq(chatSessions.id, sessionId), eq(chatSessions.ownerUserId, userId)))
    .limit(1);
  const chatSession = sessionRows[0];
  if (!chatSession) notFound();

  // Inner-join through chat_sessions so the row-owner filter belongs to
  // the message query itself — defense-in-depth on top of the explicit
  // ownership check above. Also satisfies the inherited-scope rule
  // (require-tenant-scope) which requires a join to the parent table.
  const messages = await db
    .select({
      id: chatMessages.id,
      role: chatMessages.role,
      contentMarkdown: chatMessages.contentMarkdown,
      structuredPayload: chatMessages.structuredPayload,
      createdAt: chatMessages.createdAt,
    })
    .from(chatMessages)
    .innerJoin(chatSessions, eq(chatMessages.chatSessionId, chatSessions.id))
    .where(and(eq(chatMessages.chatSessionId, sessionId), eq(chatSessions.ownerUserId, userId)))
    .orderBy(asc(chatMessages.createdAt))
    .limit(500);

  return (
    <div className="bg-muted/30 py-6">
      <Container width="md">
        <Stack gap={5}>
          <Stack direction="row" justify="between" align="center">
            <Stack gap={1} className="min-w-0">
              <Link
                href="/chat"
                className="text-xs text-muted-foreground hover:text-foreground transition-colors"
              >
                ← All chats
              </Link>
              <SessionTitleEditor sessionId={sessionId} name={chatSession.name} />
            </Stack>
            <Stack direction="row" gap={2} align="center">
              {chatSession.status === 'archived' ? (
                <Text variant="caption" className="rounded-full bg-muted px-2 py-1">
                  Archived
                </Text>
              ) : null}
            </Stack>
          </Stack>

          <ChatSurface
            sessionId={sessionId}
            sendMessage={sendMessage}
            messageCount={messages.length}
          >
            <MessageList sessionId={sessionId} messages={messages} />
          </ChatSurface>
        </Stack>
      </Container>
    </div>
  );
}
