# Instinct OSS: a self-hosted iMessage assistant

Instinct OSS is an open-source personal assistant you host. It answers in short bubbles, uses tapbacks to acknowledge longer work, and threads separate answers back to the messages they address. [Keiki](https://onkeiki.com) connects the iMessage line; it does not run the assistant.

| Text | What it does |
| --- | --- |
| “Find a train from New York to Boston this Friday after 5 pm.” | Finds the operator’s schedule or booking page without guessing a departure, fare, or seat. |
| “Find flowers for Saturday delivery under $70 in Brooklyn.” | Compares options and links you to the seller. You build the cart and pay. |
| “Compare the free plans of Linear, Asana and Trello for five people.” | Tapbacks, works in the background, and texts the pick. It still answers your other texts meanwhile. |
| “Order peonies for my mom, under $70.” | With Keiki actions on: texts the item and total, waits for your yes, then orders and reports the receipt. |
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

There is no Keiki-hosted preview or fallback. Keep the Bun process running. Set `INSTINCT_STATE_PATH` to a persistent volume (default `data/instinct.sqlite`) and use one process per database. Explicit notes and pending reminders persist there; the last 24 text messages per contact and background errands persist there too (photos and tool data are not kept in chat history). A corrected note keeps its previous value, so “what was it before?” works. “Forget this chat” erases the saved conversation and anything noted in the last 30 minutes, and “forget everything about me” also erases that contact's notes, reminders, and errands. The runtime ignores the prompt, history, and tool catalog from Keiki’s turn envelope. Keiki still processes and may retain messages as part of operating the line.

The model and public web search use your model provider account. `OPENAI_MODEL` defaults to `gpt-4.1-mini` on OpenAI. To use another provider, set `OPENAI_BASE_URL` and choose a model that supports Chat Completions with tool calls and cited web search through Responses. Out of the box it does not browse logged-in sites, check out, book, or message other people; [Keiki actions](#let-it-act) add those. Don’t text it credentials, card details, or verification codes.

To enable photo input, set `INSTINCT_ENABLE_PHOTOS=1` and use a vision-capable model. The server downloads at most two JPEG, PNG, or WebP images per turn, up to 4 MiB each, using Keiki's signed turn API. It sends them to the operator's model provider and does not store the image bytes. Other file types are not supported. For location-based errands, text a neighborhood or address; native location sharing and arrival triggers are not supported.

## Enable one-time reminders

Create a separate live key scoped to this agent with `messaging:write`. Use [List connections](https://onkeiki.com/docs/agent-api#send-through-a-connected-channel) to find your dedicated iMessage connection ID. Set that ID as `KEIKI_LINE_CONNECTION_ID` and the key as `KEIKI_MESSAGING_KEY`, then restart. The local scheduler calls Keiki only to send the due text to an approved contact; no Keiki loops run. Without these settings the model cannot schedule texts.

You can text “what happened to my reminder?” to check recent send outcomes. Accepted and queued are not device delivery. An unknown outcome is not sent again automatically, since the original may already have reached the phone. Check pending sends before replacing the messaging key: Keiki scopes its send keys to that credential.

## Background errands and check-ins

With reminders configured, a job that needs more than one search runs in the background. The assistant tapbacks the request, keeps answering other texts, and sends the result as one or two short bubbles plus source links when it is done. Each contact can have three errands running; “how's it going?” and “drop that” work. An errand interrupted by a restart runs again. Results are sent as new messages, not as replies to the original text.

Set `INSTINCT_FOLLOW_UP_TIMEZONE` to an IANA zone such as `America/Chicago` to let it check in once on a finished errand you never answered, 20 to 48 hours later and only between 9 am and 7 pm in that zone.

## Let it act

Keiki can run abilities for the agent, such as shopping, a wallet with spending caps, a browser, files, location, and secure cards for anything sensitive. Turn on Shopping or Payments under the agent's abilities in the Keiki dashboard, set `KEIKI_ENABLE_BROWSER=1` for the browser, and list published capabilities such as `cards@1.0.0` in `KEIKI_CAPABILITIES` before `bun run sync`. Then set `INSTINCT_ENABLE_KEIKI_ACTIONS=1` on your host. Your model then sees those tools on each turn; they execute on Keiki.

The server blocks any checkout or purchase authorization unless the assistant already texted a price and the contact's newest message is only a yes (“yes”, “go ahead”, “ok do it”). A question or a change is not a yes. Keiki applies its own confirmation and spending limits as well. Leave both settings unset to keep Keiki to the line only.

## Customize and test

Edit [the personality](src/prompt.ts) on your host and restart. Set `KEIKI_AGENT_NAME` before first sync if you want a different name; keep the key and name unchanged on resync to update the same agent.

```sh
bun run typecheck
bun test
```

The tests exercise signed dispatch, native reply and tapback requests, mid-turn arrivals, SQLite state, reminder sends, background errands, check-ins, and the spending gate against local fixtures. With `OPENAI_API_KEY` set, `bun run test:live-model` also runs the real model and public web search through signed dispatch with synthetic texts. It prints the observed bubbles and uses a simulated line, so it does not send texts; the shopping check uses a stand-in store tool. Use the setup above to verify actual tapbacks, reply lines, and reminder delivery on your iPhone.

The photo check uses `OPENAI_MODEL` by default; set `INSTINCT_TEST_PHOTO_MODEL` to test another vision model on the same provider. The included sign fixture was read correctly by `google/gemini-2.5-flash` on OpenRouter.

Independent example inspired by [Nizar's Instinct study](https://x.com/nizzyabi/status/2120194267066863738), [Pablo's tapbacks and reply lines](https://www.linkedin.com/posts/nizzyabi_i-built-an-agent-on-onkeiki-called-pablo-activity-7526355005851860992-4N68), and Merit Systems' [OpenInstinct](https://github.com/Merit-Systems/OpenInstinct). Not affiliated with Instinct or Merit Systems. [MIT licensed](LICENSE).
