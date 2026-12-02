// /chat — sessions list (P0-16).
//
// Server Component. Lists the current user's chat sessions newest-first,
// renders the "New chat" button (form posting to createChatSession server
// action), and links into individual sessions.
//
// Auth-gated by middleware default-deny. We also call auth() here to
// surface the user id for ownership-scoped queries. (Belt-and-braces — if
// middleware ever loosens, the server still won't leak data.)

import Link from 'next/link';

import { requireChatUser } from '@/lib/chat/require-chat-user';
import { db, chatSessions, eq, desc } from '@client/db';
import { Button, Card, Container, Heading, Stack, Text } from '@client/ui';

import { createChatSession } from './actions';

export const dynamic = 'force-dynamic';

function formatRelative(date: Date | null): string {
  if (!date) return '—';
  const ms = Date.now() - date.getTime();
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  return date.toISOString().slice(0, 10);
}

export default async function ChatHomePage() {
  // requireChatUser = requireSignedInUser (auth, soft-delete, S93 force-reauth)
  // + the per-role chat switch in client.config.json (404 when off).
  const user = await requireChatUser('/chat');
  const userId = user.id;

  const sessions = await db
    .select({
      id: chatSessions.id,
      name: chatSessions.name,
      status: chatSessions.status,
      lastMessageAt: chatSessions.lastMessageAt,
      createdAt: chatSessions.createdAt,
    })
    .from(chatSessions)
    .where(eq(chatSessions.ownerUserId, userId))
    .orderBy(desc(chatSessions.lastMessageAt))
    .limit(50);

  return (
    <div className="bg-muted/30 py-10">
      <Container width="md">
        <Stack gap={6}>
          <Stack direction="row" justify="between" align="center">
            <Stack gap={1}>
              <Heading level={1} size={2}>
                Your chats
              </Heading>
              <Text variant="muted">Conversations with the Client Portal agent stack.</Text>
            </Stack>

            <form action={createChatSession}>
              <Button type="submit" size="md">
                New chat
              </Button>
            </form>
          </Stack>

          {sessions.length === 0 ? (
            <Card>
              <div className="px-5 py-10 text-center">
                <Text variant="muted">
                  No chats yet. Start your first one with the New chat button.
                </Text>
              </div>
            </Card>
          ) : (
            <Stack gap={2}>
              {sessions.map((s) => (
                <Link
                  key={s.id}
                  href={`/chat/${s.id}`}
                  className="block rounded-lg border border-border bg-card hover:border-ring/50 hover:bg-muted/40 transition-colors px-4 py-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
                >
                  <Stack direction="row" justify="between" align="center" gap={3}>
                    <Stack gap={1} className="min-w-0 flex-1">
                      <Text variant="body" className="font-medium truncate">
                        {s.name}
                      </Text>
                      <Text variant="caption">
                        {s.status === 'archived' ? 'Archived · ' : null}
                        {formatRelative(s.lastMessageAt ?? s.createdAt ?? null)}
                      </Text>
                    </Stack>
                    <span aria-hidden="true" className="text-muted-foreground">
                      →
                    </span>
                  </Stack>
                </Link>
              ))}
            </Stack>
          )}
        </Stack>
      </Container>
    </div>
  );
}
