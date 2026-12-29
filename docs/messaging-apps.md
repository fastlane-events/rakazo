# Chat apps

Message your bots from Microsoft Teams, Slack, Telegram, WhatsApp, iMessage, SMS, or Feishu/Lark.
Replies return to the same chat app.

**Settings → Messaging** shows the chat apps configured on your server. Self-hosted operators
set them up using the [messaging setup guide](./self-host-integrations.md#messaging-apps).

| Chat app         | Direct messages        | Groups and channels                             |
| ---------------- | ---------------------- | ----------------------------------------------- |
| Microsoft Teams  | Yes                    | Not supported                                   |
| Slack            | Yes, after linking DMs | Workspace channels                              |
| Telegram         | Yes                    | Personal group linking; not broadcast channels  |
| iMessage and SMS | Yes                    | iMessage only, when supported by the connection |
| WhatsApp         | Yes                    | Not supported                                   |
| Feishu/Lark      | Yes                    | Not supported                                   |

## Link a bot to a chat app

1. Open **Settings → Messaging**.
2. Choose **Connect** next to the app. With more than one bot, pick the bot it should talk to.
3. Send the code shown from that app within 10 minutes.

From then on, messages you send there go to that bot's chat, and its replies come back to you there.
The conversation is the same one you see in the Rakazo app.

In direct messages, a voice note the chat app delivers as an audio file (Telegram, for example)
is transcribed when a voice provider that supports transcription is connected in **Voice**
settings; without one, the bot receives the audio file.

Large files may take a moment to reach the bot.

To move the app to another bot, choose **Change bot** and send the new code from the same
account; its group chats keep working. A bot answers one chat app at a time. To stop, choose
**Unlink**.

## Microsoft Teams

Install the custom Rakazo Teams app supplied by your server operator in the Microsoft tenant
that owns the bot registration, then open its personal chat. Your Microsoft 365 administrator
may need to upload and allow the app in that tenant's app catalog. A public Teams Store listing
is not required for this installation. Cross-company distribution is not yet verified.

In **Settings → Messaging**, choose **Connect** next to Microsoft Teams and pick your bot. Send
the code to the Rakazo app in a Teams direct message within 10 minutes. Until you link it, an
unlinked personal chat does not answer ordinary messages by default.

Each person links their own Rakazo account and bot. Installing the shared Teams app does not
choose one bot for everyone. Teams channels and group chats are not supported.

If installation says **Permissions needed**, ask your administrator to check that the app is
allowed for your account. Developer Portal previews also need **Upload custom apps** enabled in
your effective Teams app setup policy. Policy changes can take a few hours; see the
[Teams setup guide](./self-host-integrations.md#microsoft-teams).

## Slack

Choose **Connect** next to Slack and pick the bot that answers in your Slack workspace, then
**Link DMs** so direct messages reach your bot. **Change bot** in the workspace's menu moves it to
another bot. To have one channel answered by a different bot, open that channel's **Settings** and
pick its **Bot**. **Change bot** moves only the channels answering as the workspace's current bot.

The bot uses its memory and notes for your own messages: the Slack account that connected the
workspace or linked its DMs. A bot that is in Slack as its own agent works the same way for everyone
else in its [space](./spaces.md#share-a-space). It recognises them when their Slack email address is
the one on their Rakazo account. Their message then runs as theirs, as it does in the app: on their
own model, connected accounts and approval rules, with the bot's shared memory. When they have no
model connected, or one answer covers several people, it runs on your account instead: the bot
still uses and saves its memory, but not your connected accounts. It answers anyone else in the
workspace, including guests and other apps, the way it answers a group chat, without its memory.

When your server operator has set it up, a bot can join Slack **as its own agent**, with its own
name and picture. Ask it in chat, for example "create yourself in Slack and join #design": it shows
one card with its name there, its description and the channels it will join. Once a space owner
approves it, the agent is live and tells you its handle; a private channel still needs
`/invite @handle`. If Slack isn't connected yet, it gives you a link to connect it first. If it is already there, it says so. A space owner can also do it from Settings: open the
workspace's menu and choose **Add _bot_ to Slack as its own agent**. The agent answers only as
that bot, in channels it is invited to and in direct messages from anyone in the workspace.
**Remove _bot_ from Slack** takes it out again. Only the space owner can add an agent: when
someone else asks, the bot says so and changes nothing.

You can also set up channels by asking the bot in chat, instead of in a channel's **Settings**:

- "Join #design" joins a public channel. A private channel needs someone in it to type
  `/invite @name`; the bot says so.
- "Only answer when mentioned in #design" or "listen in #design" sets **Replies to** for that
  channel.
- "In #design, a ✅ from Killian means approved" adds to that channel's **Instructions for this
  room**. Ask it to clear them to start over.

Mention the bot to bring it into a thread. After that it reads every reply there as meant for it, so
nobody has to mention it again; it stays out of messages that mention someone else, and of channels
set to answer only when mentioned. A message another app posts under someone's own account counts as
theirs, at most five in ten minutes per thread, but never as the owner's approval. Posts from other
bots stay ignored.

The bot can also write to your colleagues itself. Ask it, in its chat or in Slack, to "ask Killian
for the event photo": it sends Killian a direct message under its own name, asks on when something
is missing, and brings the answer back to the chat where you asked. What Killian adds in the next two
weeks, such as the photo itself, comes back there too. Your own request sends at once.
When someone else's message leads to it, you approve the exact text on a card first.

Once a bot is in Slack itself it is a member of its own. It reads channels and threads, sees who
reacted, opens files shared there, and posts messages and files under its own name, in its scheduled work too.
Files it attaches go in the same message as its answer, so one reaction covers both. It no longer
gets anyone's personal Slack connection, even when one is connected: it can't write as you.

Anyone in the bot's space changes these at once, as in Settings. When someone outside the space asks,
the bot shows a card that anyone in the space can approve. The channel's bot, which the member who
connected the channel picks, and its automated-sender rules are still set in its **Settings**.

A [routine](./routines.md) can also start from a **Slack message**.

## Telegram

Open the Telegram bot supplied by your server operator, start a chat, and send the link code.
If your server offers several Telegram bots, each can link to a different Rakazo bot.
For groups, follow the privacy-mode instructions below.

## iMessage and SMS

Send the link code to the number supplied by your server operator. SMS is direct-message only.
For iMessage, ask your operator whether the configured connection supports personal group linking.
Some shared numbers require you to message first before the bot can reply.

## WhatsApp

Open a direct chat with the WhatsApp number supplied by your server operator, then send the link
code. Group chats are not supported.

## Feishu/Lark

Open a direct chat with the Feishu or Lark app supplied by your server operator, then send the
link code. Group chats are not supported.

## Group chats

Personal group linking is available on Telegram and supported iMessage connections. Add the Telegram
bot or iMessage number to a group. The invite appears under **Requests** in
**Settings → Messaging**; choose **Approve** or **Decline**. Approved groups are listed under
**Conversations**, where you can **Leave** one at any time.

You can also answer an invite or a connection request by replying YES or NO to its message, within a
day and before anything else arrives from the line.

On Telegram and supported iMessage groups, linking is personal: each linked member gets
their own invite under **Requests**, and messages from approved linked members reach each approved
member's own bot. On Telegram, members who have not linked only trigger a one-time intro note in
the group. Turn privacy mode off so the bot hears the whole group: in BotFather run `/setprivacy` and
choose **Disable**, or make the bot a group admin. With privacy mode on it only sees messages that
mention it. Telegram broadcast channels are not group chats; posts there never reach your bot.

Slack rooms added through a workspace are team conversations, the only ones with per-room
settings. Open a conversation's **Settings** to decide how the bot behaves there:

- **Listening**: **Listen** to everything, or **Mentions only**. Either way, the bot answers when
  mentioned directly.
- **Reactions**: in a room the bot listens to, an emoji reaction counts like a message, so "Publish
  when someone reacts with ✅" works as room guidance.
- **Room guidance**: plain-language rules for the room, such as "Engage when someone asks about
  invoices. Ignore small talk."
- **Automated senders**: for each bot or integration that posts in the room, choose **Ignore**,
  **Group updates** into a periodic digest, **Always act**, or **Treat like a person**.
