# Instinct OSS: an open-source iMessage personal assistant

Instinct OSS is an open-source starter for building an Instinct-style personal assistant on [Keiki](https://onkeiki.com). Text it to look up travel, get a grocery cart ready, remember an aisle-seat preference, or set a reminder. The personality is terse and practical: it leads with what it found and says plainly what's still on you.

## What can I text it?

| Text | What it does |
| --- | --- |
| “Find a train from New York to Boston this Friday after 5 pm.” | Looks up options and sends source links, times, and fares it can verify. |
| “Find flowers for Saturday delivery under $70 in Brooklyn.” | Compares options and can get the cart ready if the site permits it. You submit and pay. |
| “Remember I like an aisle seat.” | Saves that preference for your next errand. |
| “Remind me in 10 minutes to call the dentist.” | Schedules a message back in the same thread. Ask it to list or cancel reminders anytime. |
| “If I haven't picked a train by 8 pm Eastern, remind me.” | Schedules a requested follow-up and stays quiet if the errand is closed. |

## How do I run it?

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

3. Open **Instinct OSS** in Keiki. In **Test**, try “remember I like an aisle seat” to check the voice and inspect its tool calls. Then attach an [iMessage line](https://onkeiki.com/docs/channels#imessage-lines) under **Channels**. If a shared iMessage number is available on your plan, use its join link. To check actual delivery, text a short reminder from Messages and wait for it in the same thread; **Test** is not a real delivery test.

Keiki hosts the agent and runs its [browser, schedules and conversation](https://onkeiki.com/docs/cloud-agents). The starter installs Keiki's official Instinct capability for per-user errand and preference storage. No separate web server, database, cron service, or model API key is required. Browser work depends on what each site supports.

Sync enables steering, but the SDK does not sync timing or mid-turn policy. The hosted agent uses the Keiki policy on its key. To stop active work when a new text arrives instead of waiting for the next tool boundary, set `steering_config.midTurnStrategy` to `interrupt` via the [developer API](https://onkeiki.com/docs/cloud-agents#developer-rest-api) using a dedicated org-wide key; it applies to that key's agents.

## What can I customize?

Edit [the personality and tool instructions](src/prompt.ts) or [the agent configuration](src/agent.ts), then run `bun run sync` with the same key and agent name. Changing the name or key can create a separate agent. Set `KEIKI_AGENT_NAME` before the first sync if you want a different name.

The starter is intended for a private 1:1 thread with someone you authorize. It is instructed to stop before buying, booking, or sending anything to a third party. For a site that needs a login or final confirmation, it uses Keiki's [browser handoff](https://onkeiki.com/docs/capabilities) so you can take over. Don't paste passwords, payment details, or one-time codes into Messages. Review the live page before submitting. Wallet checkout, phone calls, and email or calendar integrations are not configured by this starter.

## How do I test changes?

```sh
bun run typecheck
bun test
```

The tests run the real SDK against a local stub, with no Keiki account or iMessage line. Use the quickstart to check live behavior.

Independent example inspired by [Instinct](https://instinct.com/) and the errand workflow in Merit Systems' [OpenInstinct](https://github.com/Merit-Systems/OpenInstinct). Not affiliated with either project. Starter source is [MIT licensed](LICENSE); Keiki is the managed runtime.
