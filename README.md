# Instinct OSS: a self-hosted iMessage assistant

Instinct OSS is an open-source personal assistant you host. It answers in short bubbles, uses tapbacks to acknowledge longer work, and threads separate answers back to the messages they address. [Keiki](https://onkeiki.com) connects the iMessage line; it does not run the assistant.

| Text | What it does |
| --- | --- |
| “Find a train from New York to Boston this Friday after 5 pm.” | Finds the operator’s schedule or booking page without guessing a departure, fare, or seat. |
| “Find flowers for Saturday delivery under $70 in Brooklyn.” | Compares options and links you to the seller. You build the cart and pay. |
| “Remember I like an aisle seat.” | Saves the preference on your server. |
| “Remind me in 10 minutes to call the dentist.” | Schedules a one-time text from your server when reminders are configured. |
| “What time does this sign say?” + a photo | Reads the photo when image input is enabled. |

## Get it running

1. Install [Bun](https://bun.sh). Choose a public HTTPS endpoint on your server ending in `/keiki/turn`. In [Keiki](https://onkeiki.com), get a dedicated setup key with agent, tool, config, alert, and capability write permissions.

   ```sh
   git clone https://github.com/Mail-0/instinct-oss.git
   cd instinct-oss
   bun install --frozen-lockfile
   cp .env.example .env
   # Set KEIKI_API_KEY and KEIKI_DISPATCH_URL, then:
   bun run sync
   ```

2. In the agent’s **Connect your agent** settings, choose **Generate secret** for the [push endpoint](https://onkeiki.com/docs/external-harness#configure-an-agent). Leave the line disconnected for now.
3. Set `KEIKI_SIGNING_SECRET`, `OPENAI_API_KEY`, and `KEIKI_ALLOWED_SENDERS` on your Bun host. The allowlist is a comma-separated list of phone numbers in E.164 format, such as `+12025550123`. Run `bun start` behind your HTTPS proxy. The server listens on port 8789 by default; `GET /healthz` checks that it is up. The model key and signing secret are not sent by sync.
4. Attach a dedicated [iMessage line](https://onkeiki.com/docs/channels#imessage-lines) in **Channels** with group chats off. Text from an approved number and try two unrelated questions in quick succession, then a longer search. Group chats and Apple ID email handles are not supported.

There is no Keiki-hosted preview or fallback. Keep the Bun process running. Set `INSTINCT_STATE_PATH` to a persistent volume (default `data/instinct.sqlite`) and use one process per database. Explicit notes and pending reminders persist there; recent chat context stays in process memory and is lost on restart. The runtime ignores the prompt, history, and tool catalog from Keiki’s turn envelope. Keiki still processes and may retain messages as part of operating the line.

The model and public web search use your model provider account. `OPENAI_MODEL` defaults to `gpt-4.1-mini` on OpenAI. To use another provider, set `OPENAI_BASE_URL` and choose a model that supports Chat Completions with tool calls and cited web search through Responses. The starter does not automate logged-in browsing, checkout, bookings, or third-party messages. Don’t text it credentials, card details, or verification codes.

To enable photo input, set `INSTINCT_ENABLE_PHOTOS=1` and use a vision-capable model. The server downloads at most two JPEG, PNG, or WebP images per turn, up to 4 MiB each, using Keiki's signed turn API. It sends them to the operator's model provider and does not store the image bytes. Other file types are not supported. For location-based errands, text a neighborhood or address; native location sharing and arrival triggers are not supported.

## Enable one-time reminders

Create a separate live key scoped to this agent with `messaging:write`. Use [List connections](https://onkeiki.com/docs/agent-api#send-through-a-connected-channel) to find your dedicated iMessage connection ID. Set that ID as `KEIKI_LINE_CONNECTION_ID` and the key as `KEIKI_MESSAGING_KEY`, then restart. The local scheduler calls Keiki only to send the due text to an approved contact; no Keiki loops run. Without these settings the model cannot schedule texts.

You can text “what happened to my reminder?” to check recent send outcomes. Accepted and queued are not device delivery. An unknown outcome is not sent again automatically, since the original may already have reached the phone. Check pending sends before replacing the messaging key: Keiki scopes its send keys to that credential.

## Customize and test

Edit [the personality](src/prompt.ts) on your host and restart. Set `KEIKI_AGENT_NAME` before first sync if you want a different name; keep the key and name unchanged on resync to update the same agent.

```sh
bun run typecheck
bun test
```

The tests exercise signed dispatch, native reply and tapback requests, mid-turn arrivals, SQLite state, and reminder sends against local fixtures. With `OPENAI_API_KEY` set, `bun run test:live-model` also runs the real model and public web search through signed dispatch with synthetic texts. It prints the observed bubbles and uses a simulated line, so it does not send texts. Use the setup above to verify actual tapbacks, reply lines, and reminder delivery on your iPhone.

The photo check uses `OPENAI_MODEL` by default; set `INSTINCT_TEST_PHOTO_MODEL` to test another vision model on the same provider. The included sign fixture was read correctly by `google/gemini-2.5-flash` on OpenRouter.

Independent example inspired by [Nizar's Instinct study](https://x.com/nizzyabi/status/2120194267066863738), [Pablo's tapbacks and reply lines](https://www.linkedin.com/posts/nizzyabi_i-built-an-agent-on-onkeiki-called-pablo-activity-7526355005851860992-4N68), and Merit Systems' [OpenInstinct](https://github.com/Merit-Systems/OpenInstinct). Not affiliated with Instinct or Merit Systems. [MIT licensed](LICENSE).
