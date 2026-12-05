# Office chat and private messages

Huddle Cafe keeps the two common Discord detours inside the virtual office: sharing a Google Doc during a call and sending a colleague a private message.

## User experience

- **Office chat** opens from Chat in the office header and is the only thing in the floating panel. Its saved history is visible to current members of the office’s workspace, including people outside the live call. The header states this audience. After leaving a call, the last office chat remains available for this tab. The existing LiveKit room stays mounted while the panel is open; microphone and Leave remain reachable. Closing chat restores focus to its opener. Escape closes chat before affecting the room, and typing or composing text does not trigger media shortcuts.
- **Messages** is always present in the workspace rail, and leads to `/workspace/<slug>/chat`, the signed-in person's private messages in that workspace and nothing else. There the conversation list stands where a workspace’s room list stands — face, name and what is waiting — and choosing one opens it in the main view at `/workspace/<slug>/chat/<conversationId>`. Returning to Messages reopens the last accessible DM, remembered in this browser per account and workspace; an unavailable or inaccessible remembered thread leaves the list available. A new selection or notification click takes priority over a pending restore. The list carries that workspace's unread total, loads older conversations, and offers **New** to search the workspace's colleagues by name or email.
- **Private messages** belong to a workspace and are restricted to their two participants, who must both still be in that workspace: the same pair has a separate thread per workspace they share, and leaving a workspace ends access to its threads. Deleting a workspace deletes its threads. Profile popups offer a quick message, and Open conversation goes to its page in the workspace on screen.
- Where the columns do not fit, the rail and the list beside it become one drawer and the room chat becomes a bottom sheet, so the room above it keeps playing while you type. A floating button on the room leads to Messages in one tap.
- Going to a Messages page puts the room-chat panel away rather than floating one conversation over another; it is still open on the way back to the floor. The call is not put away with it: it lives in the app shell, so a private conversation, settings or the floor all keep you in the room, and a small rectangle of it (`MiniCall`) stands wherever the room's own page is not on screen.

## Sending and reading

Messages contain trimmed text of up to 4,000 characters, up to four pictures, or both. HTTP(S) links open in a new tab with `noopener noreferrer`; other content stays plain text. There are no previews, threads, or reactions. Senders can edit the text of their own messages and delete them; whoever runs a workspace can also delete messages in its rooms.

Drafts belong to an office or DM recipient and live in the current tab. Profile quick messages and contextual/standalone DMs share the same person-keyed draft, including multiline text and uncertain-send retry identity. A send captures its target, body, draft revision, and client send ID. In a thread, a failure appears above that target’s retained composer; the quick popup shows its error with the same retained draft. There is no unsent message in the transcript. Retry uses the same ID and body; editing creates a new attempt. Switching targets while a send is pending cannot clear or send another conversation’s draft.

The initial history fetch returns the latest 50 messages in chronological display order. Older history and forward catch-up have separate cursors. Public sequence values increase within each office or DM; global storage counters stay private. History cursors use public message IDs resolved within the authorized target, preserving stable order even when timestamps tie. Catch-up drains every page after a gap. A send response may merge its own message, but never advances the catch-up cursor past unseen arrivals.

Only incoming IDs actually intersecting the selected transcript viewport are acknowledged, and only while the document is visible and focused. Opening a thread does not mark all its history read. Office receipts are independent for each user. Unread badges count all unread messages; the separate new-message button counts only new incoming arrivals that have not yet been displayed and jumps to their first message. Older-history loading preserves the reading position.

The visible active thread polls every 3 seconds. One provider polls visible conversation summaries and the remembered office unread count every 5 seconds, preserving every explicitly loaded recent page. Recent-page cursors encode JSON `[conversationId, lastMessageId|null]`; the authorized message ID preserves the original page position when that conversation receives new activity, and `null` represents an empty thread. The colleague picker polls its selected workspace while visible. Focus and visibility resume refreshes; requests are coalesced. Permanent access errors clear private transcript data and stop its polling; transient failures keep the current data with Retry.

## Storage and authorization

SQLite is the source of truth. Messaging uses authenticated server actions, separate from LiveKit data channels and media state.

| Table | Purpose |
| --- | --- |
| `conversations` | One canonical ordered participant pair, private last-message storage sequence and date |
| `conversation_aliases` | Preserves links to conversations merged by migration |
| `messages` | DM history with stable public IDs, target-local delivery order, and recipient read dates |
| `office_messages` | Saved office history with stable public IDs and target-local delivery order |
| `office_message_reads` | Exact per-user office-message receipts |
| `message_send_keys` | Unique sender/client-send-ID registry pointing to exactly one DM or office message |

Every DM operation resolves aliases and checks the authenticated participant. Every office operation checks current workspace membership, regardless of live-call membership. Directory access is checked again after its asynchronous lookup. Cross-target cursors, receipts, and send IDs are rejected without exposing another conversation.

Sending runs in a synchronous immediate transaction: authorize, validate an existing retry or insert the message and send key, and update DM activity together. The same sender/key/target/body returns the committed message; conflicting reuse is rejected across both message kinds. The registry references messages instead of copying plaintext. Conversation creation is canonical and unique, including concurrent attempts from opposite participants.

A retried send that already committed is answered first, since it writes nothing new. A new message or an edit then needs chat writes in the target's workspace: once that workspace's rooms are closed, the action answers `ROOMS_CLOSED`, which is not terminal, so the room or thread stays readable. Deleting stays possible: the sender can withdraw a message, and whoever runs the workspace can remove one in its rooms. A new DM thread is not opened in a closed workspace. A DM thread from before workspaces scoped them (no workspace) takes new messages and edits only while its two people share a workspace that is neither suspended nor closed, never takes pictures (its composer offers no picture button), and still lets the sender delete their own message; a refusal there says you no longer share an open workspace with this person. Typing in such a thread follows the same rule, and pictures already in its draft are explained instead of failing on send.

Deleting an office cascades its messages, receipts, and send keys. Deleting a workspace cascades its offices and their chats. Both retain global DMs, and confirmation prompts explain the loss of saved office history. Application errors and live unread announcements do not include message bodies.

## Migration

`drizzle/0004_red_ser_duncan.sql` adds office chat and retry tracking, assigns stable storage sequences, and merges legacy reversed duplicate DM pairs deterministically. It preserves message IDs, content, read dates, and old conversation links through aliases. `drizzle/0005_dry_shinko_yamashiro.sql` adds and backfills `delivery_sequence` independently for each DM and office, with a unique target/local-sequence index; existing IDs, receipts, and retry keys are retained. The shared migration runner checks foreign keys before committing and rolls back a failing migration. Apply committed migrations with `pnpm db:migrate`; development also applies them during normal startup. Back up the SQLite database before production migration.

## Implementation map

- `src/lib/db/schema.ts` and `drizzle/`: schema, indexes, constraints, and migration.
- `src/actions/messages.ts`: canonical DMs, atomic sends, history, exact receipts, and paginated global summaries.
- `src/actions/office-messages.ts`: membership-gated office history, sends, receipts, unread count, and colleague directory.
- `src/components/chat/chat-panel.tsx`: shared controller, drafts, summaries, conversation data, and the room-chat panel.
- `src/components/chat/messages-sidebar.tsx`: the Messages column — conversation list and colleague picker.
- `src/app/(main)/workspace/[workspaceSlug]/chat/`: workspace Messages pages and remembered-thread restore; `src/app/(main)/chat/` retains legacy conversation routes.
- `src/components/chat/chat-view.tsx`: shared active-history and receipt owner.
- Existing chat header, input, message list, and profile popup: accessible presentation and interaction.
- Main layout, workspace rail, office sidebar, and office room: entry points and responsive call-preserving shell.

## Validation

Automated tests cover atomic rollback, retry conflicts across kinds and targets, canonical creation, membership and participant authorization, scoped pagination with timestamp ties and long catch-up gaps, target-local public ordering, stable recent-page positions, shared quick/thread multiline drafts and retry identity, exact independent receipts, directory revocation, global summaries, legacy aliases, migration rollback, and deletion cascades. They also cover the Messages column linking to each conversation’s page and the room-chat panel standing down there. The initial implementation’s live browser checks covered panel navigation, sending, drafts, links, focus, responsive layout, and continuity of the mounted call; the move of private messages onto their own pages was checked again in a browser at 1440 and 420 wide.
