# DST agent

One always-on service for Railway. It signs in to the DST backend with its own account and does two jobs:

1. **Trading Bot**: the pre-match Over/Under trader from the bookmark (v1.15 rules), with SS exposure alerts and comps-moved alerts. One copy, no browser tab.
2. **Morning brief**: yesterday's settled results by sport and bet type, in-play, and what the Trading Bot did, sent as a Slack DM at 8:10 am New York time.

3. **Slack front door**: traders @mention the agent in a channel, or DM it, with a task in plain words ("trade all non-NBA/NFL for the next 8 hours", "what is the bot doing", "how do I verify a bet"). Claude reads the message and picks one of the agent's tools.

Risky actions go to Slack with Approve / Reject buttons. Nothing in the repo holds a password or token.

## Modes

| Mode | What it does |
|---|---|
| `watch` | Logs what it would do. Changes nothing. This is how it starts. |
| `ask` | Sends each move to the approver's DM. Applies it only if approved within 5 minutes and the market has not changed. |
| `trade` | Changes prices and lines itself. Switching to it needs a button press from an admin. |

## Slack commands

`/tradingbot status | watch | ask | trade | stop | start | sport nba off | sport nba on | sport global-basketball off | log | brief`

Only the Slack users listed in `SLACK_ADMIN_IDS` can use the command or press buttons.

## Slack front door

| The agent can | How |
|---|---|
| Report on, assign and stop the Trading Bot | Leagues to include or leave out, mode, and hours. When the hours run out it goes back to `watch` with every league ticked. |
| Send the morning brief | On request as well as at 8:10 am. |
| Answer from the training documents | Every `.md` file in `knowledge/`, plus `HANDOVER.md`. |
| Log what it cannot do yet | Posts the request to the activity channel so the gaps are visible. |

- Who can give tasks: `SLACK_ADMIN_IDS` and `SLACK_TRADER_IDS`. Anyone else gets a refusal.
- An assignment in `trade` mode always goes to the approver first and lapses after 30 minutes. `watch` and `ask` start at once.
- Claude can act only through the tools in `src/assistant.js`. Activations, settlement, voids, custom markets and promoted bets have no tool yet; it says so and logs the request.
- While the trading tool cannot be reached, every tool that needs it answers with the reason and changes nothing. `BACKEND_ENABLED=false` runs the front door alone.

## Safeguards

- Only trades markets whose game is still `pregame` and has not reached its start time.
- Never adjusts a market whose single projection is 0; it alerts a trader instead.
- At most 40 moves an hour. Stops itself after 3 errors in a row and says so in Slack.
- Stands down for 5 minutes on any market a trader changes.
- Never turns a market or player on or off. Never turns Auto Trade back on.
- If a line move or single-projection raise does not come back as asked, it drops to `watch`.
- `/tradingbot stop` is the kill switch.

## Set up

### 1. Backend account
Create a trader-level account for the agent. It signs in with email and password through the same `login` call the trading tool uses. The token lasts 48 hours and the agent signs in again by itself.

### 2. Slack app
At api.slack.com/apps create an app in the DST workspace with:
- Bot token scopes: `chat:write`, `im:write`, `commands`, `app_mentions:read`, `im:history`
- Event Subscriptions request URL: `https://<your-railway-domain>/slack/events`, bot events `app_mention` and `message.im`
- App Home: turn on the Messages tab so people can DM it
- Interactivity request URL: `https://<your-railway-domain>/slack/actions`
- Slash command `/tradingbot` with request URL: `https://<your-railway-domain>/slack/commands`
- Install it, then invite the bot to the channel it should post in.

### 3. Railway
- New project from this repo. Railway runs `npm start`. No build step and no dependencies.
- Add a volume mounted at `/data` and set `DATA_DIR=/data` so the mode and sport ticks survive a redeploy.
- Generate a public domain (needed for the Slack URLs above).
- Set the variables in `.env.example`.

### 4. First run
It posts "Trading Bot started in watch mode" to the channel. Try `/tradingbot status`, then `/tradingbot brief`.

## Layout

```
src/config.js        settings and trading numbers
src/backend.js       sign-in, GraphQL and Bet Activity calls
src/trader/rules.js  trading rules (pure functions, tested)
src/trader/bot.js    the loop: read markets and bets, decide, act or ask
src/daily/brief.js   morning brief
src/approvals.js     Slack approval requests
src/slack.js         Slack client and signature check
src/server.js        /health, /slack/actions, /slack/commands, /slack/events
src/assistant.js     Slack front door: Claude tool loop and the tools it may use
src/knowledge.js     search over knowledge/*.md
knowledge/           training documents as Markdown
test/                node --test
```

## Not yet ported from the browser procedures
Betting groups check, promoted bets build, touchdown and player activations, Euro injury check. Each needs its backend calls mapped before it can run here.
