# Instinct OSS: an open-source iMessage personal assistant

Instinct OSS is an open-source iMessage assistant built on [Keiki](https://onkeiki.com). Text it to look up travel, get a cart ready, remember an aisle-seat preference, or set a reminder. It answers in short bubbles, uses tapbacks to acknowledge longer work, and threads separate answers back to the messages they address.

## What can I text it?

| Text | What it does |
| --- | --- |
| “Find a train from New York to Boston this Friday after 5 pm.” | Looks up options and sends source links, times, and fares it can verify. |
| “Find flowers for Saturday delivery under $70 in Brooklyn.” | Compares options and can get the cart ready if the site permits it. You submit and pay. |
| “Remember I like an aisle seat.” | Saves that preference for your next errand. |
| “Remind me in 10 minutes to call the dentist.” | Schedules a message back in the same thread. Ask it to list or cancel reminders anytime. |
| “If I haven't picked a train by 8 pm Eastern, remind me.” | Schedules a requested follow-up and stays quiet if the errand is closed. |

## Try it in Keiki

1. Install [Bun](https://bun.sh) and sign in to [Keiki](https://onkeiki.com). Your org needs API-key access and a plan that supports the managed tools and messaging.
2. Create a new key in **Settings → API Keys**. For a scoped key, SDK sync needs write access to agents, tools, config, alerts, and capabilities. Keep this key separate from other agents.

   ```sh
   git clone https://github.com/Mail-0/instinct-oss.git
   cd instinct-oss
   bun install --frozen-lockfile
   cp .env.example .env
   # Put the key in KEIKI_API_KEY in .env, then:
   bun run sync
   ```

3. Open **Instinct OSS** in Keiki. In **Test**, try “remember I like an aisle seat” to check the voice and inspect its tool calls. Keep the line disconnected in this mode for private use: the hosted starter does not restrict who can trigger a turn over iMessage.

For this dashboard preview, Keiki hosts the model loop. In both modes, Keiki runs the browser, reminders, conversation history, iMessage line, and per-user errand and preference storage. Browser work depends on what each site supports.

Sync enables steering, but the SDK does not sync timing or mid-turn policy. The hosted agent uses the Keiki policy on its key. To stop active work when a new text arrives instead of waiting for the next tool boundary, set `steering_config.midTurnStrategy` to `interrupt` via the [developer API](https://onkeiki.com/docs/cloud-agents#developer-rest-api) using a dedicated org-wide key; it applies to that key's agents.

## Self-host it and text it

1. Complete the quickstart without attaching a line. Generate the agent's **signing secret** in Keiki's [external harness settings](https://onkeiki.com/docs/external-harness#configure-an-agent).
2. On your Bun host, set `KEIKI_SIGNING_SECRET`, `OPENAI_API_KEY`, and `KEIKI_ALLOWED_SENDERS` in the environment. Use a comma-separated list of full phone numbers such as `+12025550123`. Run `bun start` and expose the server behind HTTPS. It listens on port 8789 by default; `/healthz` returns its health status.
3. In the environment where you sync, set `KEIKI_DISPATCH_URL` to your public HTTPS endpoint ending in `/keiki/turn`, then run `bun run sync` again with the same agent name and Keiki API key. The OpenAI key and signing secret stay on your server and are not sent by sync.
4. Attach an [iMessage line](https://onkeiki.com/docs/channels#imessage-lines) under **Channels**, with group chats off. Text it from an approved number. Try two unrelated questions in quick succession to see separate reply lines, then send a longer travel search to see a tapback before the result.

Your server runs the model and rejects unsigned dispatches. Only approved 1:1 phone-number conversations can run the model or errand tools. Group chats and Apple ID email handles aren't supported in this private mode. This isn't a standalone iMessage provider; Keiki still runs the line and managed tools.

## What can I customize?

Edit [the personality and tool instructions](src/prompt.ts) or [the agent configuration](src/agent.ts), then run `bun run sync` with the same key and agent name. Changing the name or key can create a separate agent. Set `KEIKI_AGENT_NAME` before the first sync if you want a different name.

The assistant is instructed to stop before buying, booking, or sending anything to a third party. For a site that needs a login or final confirmation, it uses Keiki's [browser handoff](https://onkeiki.com/docs/capabilities) so you can take over. Don't paste passwords, payment details, or one-time codes into Messages. Review the live page before submitting. Wallet checkout, phone calls, and email or calendar integrations are not configured.

## How do I test changes?

```sh
bun run typecheck
bun test
```

The tests use local fixtures without a Keiki account, model key, or iMessage line. Use the self-hosted setup to check live behavior.

Independent example inspired by [Nizar's Instinct study](https://x.com/nizzyabi/status/2120194267066863738), [Pablo's tapbacks and reply lines](https://www.linkedin.com/posts/nizzyabi_i-built-an-agent-on-onkeiki-called-pablo-activity-7526355005851860992-4N68), and Merit Systems' [OpenInstinct](https://github.com/Merit-Systems/OpenInstinct). Not affiliated with Instinct or Merit Systems. Starter source is [MIT licensed](LICENSE).
