# Trading Bot handover

For: engineering, to build this into the trading tool (TT).
Source of truth for behaviour: `src/trader/rules.js` (pure functions) and `test/rules.test.js`. This file explains them.
Version: matches Trading Bot bookmark v1.17 (21 Dec 2026), which has the game-start check, the zero-projection rule and the steps and counts Jason set that day. Last updated 21 Dec 2026.

## 1. What we are trying to achieve

Traders turn Auto Trade off on a pre-match O/U market when betting activity calls for a move, then adjust price or line by hand. We want the tool to make those adjustments itself, the way a good trader would:

- React when sharp users, winning users or a rush of bets hit one side of a market.
- Check comps first. If our line is off the comps and the bets are on the side our line favours, move to the comps.
- Otherwise shorten the bet side in small steps relative to the comp price, without going far from comps and without creating an arbitrage.
- Hold a price we have cut until comps pass it, then follow.
- Hand the market to a trader when the rules run out.
- Alert traders about two things humans miss: large one-sided (SS) exposure, and comps moving away from a market that has Auto Trade off.

Coverage: every league that has O/U or SS markets, including soccer and Global Basketball (EuroLeague, NBL, CBA, ACB). O/U markets are monitored and adjusted; SS markets are monitored for exposure.

Non-goals: it never turns a market or player on or off, never turns Auto Trade back on, does not trade in-play, does not trade game props or exotics, and does not react to injury news (traders deactivate and reactivate; the bot resumes once the market is active).

## 2. Inputs

### 2.1 O/U market row (O/U Trading Report v2)

GraphQL `queryOUActivities(page, limit, filter, sort)` on `trading-tool-v2-us/graphql`. Fields used:

| Field | Meaning | Used for |
| --- | --- | --- |
| `_id` | Market id | `setPrices`, `setProjections` |
| `stackId` | Stack id | `setAutoLine` |
| `type` | `"o/u"`, `"gp"`, `"ex"` | Only `"o/u"` is traded |
| `title` | Player name | Matching bets to the market |
| `statistic.title` | Statistic, e.g. `shots-on-goal` | Matching bets to the market |
| `league.name` | Lower case: `nhl`, `nba`, `nfl`, `ncaafb`, `ncaamb`, `ebl`, `acb` and so on | Trigger count per league |
| `game.shortTitle`, `game.date`, `game.status` | Game, ISO start time, status (`pregame` seen) | Game-start check |
| `line` | Our O/U line | |
| `prices.under`, `prices.over` | Our decimal prices | |
| `autoLine` | Auto Trade on/off | Trader-change detection, comps-moved alerts |
| `active`, `playerActive` | Market and player active | Only active markets are traded |
| `projection.manualSS`, `projection.calculated` | Single (SS) projection (manual overrides calculated) | A line cannot be set above it. A value of 0 means the market has shut off (section 4, step 0) |
| `winningUsers.under/over`, `sharpUsers.under/over`, `wager.under/over` | The market's betting totals per side | Which side the betting has been on (section 6.2) |
| `comps.<book>[]` each `{line, over, under, isEnabled}` | Comp lines per book | Everything in section 4 |

Books read: bet365, betmgm, bovada, draftkings, fanduel, nextbet, pinnacle, pointsbet, fanatics, unibet, espnbet, sportsbet_au, beteasy_au, betvictor, betano.

### 2.2 Bets (Bet Activity)

`POST /api/proxy/post?url=https://custom-markets.../api/trading-reports/bet-activity` with `{created: {$gte, $lte}, localCurrency: false, page, limit, historic: false, type}`.

- `type: "O/U"` returns Over and Under bets together, all leagues.
- `type: "SS"` with `result: "Pending"` returns pending one-sided bets.

Bet fields used: `_id`, `created`, `type` (`Over`, `Under`, `SS`), `isAcca`, `league` (upper case: `NHL`, `NBA`, `NFL`, `NCAAFB`, `NCAAMB`, `EBL`), `keyPlayer`, `keyStatistic`, `statisticValue`, `userId`, `sharpUser`, `sharpBet`, `odds`, `result`, `game`, `gameTitle`, `exchanged.USD.amount`, `exchanged.USD.exposure`.

### 2.3 Winning users

GraphQL `queryUsersReport(filter: {range: "thirtyDays", winning: true}, limit: 10000, page: 1) { data { user { id isWinning } } }`. About 3,000 users. Refreshed every 30 minutes. A bet has no winning flag of its own; membership is checked by `userId`.

### 2.4 Matching a bet to a market

Key = league + player + statistic, each lower-cased with punctuation turned into hyphens, and the statistic's words sorted. Sorting is needed because the two sources word some statistics differently ("Total Rebounds" and `rebounds-total`).

## 3. Definitions and constants

| Name | Value | Notes |
| --- | --- | --- |
| Sharp bet | `sharpUser` or `sharpBet` true on the bet | |
| Winning user | `userId` in the winning users list | A sharp user who is also winning counts as sharp only |
| Trigger count N | 3 for NHL, EuroLeague, NCAAB, WNBA, MLB; 4 for NBA and NCAAF; 5 for NFL; 3 for any other league | Net different winning users on one side since the last step. Set by Jason on 21 Dec 2026 |
| Rush | 5 or more single bets on one side of one market inside 30 seconds, from any accounts | Counts like one sharp bet. Ignored if both sides have 5, if older than 90 seconds, or during a trader cooldown |
| Price steps | Comp mean at our line minus 0.07, 0.10, 0.18 for steps 1, 2, 3 | Set by Jason on 21 Dec 2026, "for now" |
| Fallback steps | Our own price minus 0.10, 0.06, 0.04 | Only when there are no comps at all |
| Floor | 1.60 | Never price a side below this |
| Book margin | 1.064 | The tool sets the other side itself to hold this |
| Trader cooldown | 5 minutes | After a change the bot did not make |
| Move cap | 40 moves an hour | |
| Error stop | 3 errors in a row | |
| Global Basketball | EuroLeague (`ebl`), NBL, CBA, ACB (`acb`) | One group for filters and for switching on or off. Each league still has its own count |
| Usable comp | `isEnabled`, has `line`, `over` and `under`, and the line is a half line (x.5) | The last usable entry per book is used. Disabled comps are never used |

Only single bets count (`isAcca` false), only `Over` and `Under` types, and only bets placed after the bot started.

## 4. Decision flow for one market

Run on every refresh (12 seconds) for each row where `type` is `o/u`, `active` and `playerActive` are true, `game.status` is `pregame` and `game.date` is in the future.

State kept per market: `steps` (0 to 3), `side` (side stepped on), `sharpSteps`, `last` (last seen prices and line), `ours` (prices after our own last move), `traderAt`, `rushUsedAt`.
Tally kept per market key since the last step: winning users on the under and over (sets of user ids), sharp bets under and over, stake under and over.

0. **Single projection is 0.** If the effective single projection (`manualSS` when set, else `calculated`) is 0, the market has shut off. Do not adjust it in any way. Alert a trader once (Slack or an in-tool notification): "single projection is 0, the market has shut off, a trader needs to set the projection". Skip the rest of the flow for this market until the projection is no longer 0.
1. **Detect a trader change.** If prices or line differ from `last`, Auto Trade is off, and the prices are not the ones we set, a trader changed it: set `traderAt` to now, clear the tally, forget `ours`.
2. **Line changed** (by anyone): reset `steps` and `side`, clear the tally.
3. **Cooldown.** If within 5 minutes of `traderAt`, do nothing.
4. **Rush.** If one side has a rush and the other does not, raise that side's sharp count to the amount needed for a step (1, or 2 if a sharp step was already taken).
5. **Mixed sharps.** Sharp bets on both sides: clear the tally, no move.
6. **Pick the side and reason**, in this order:
   - Sharp bets on the under at or above the sharp need (1 for the first sharp step, 2 after that) → under.
   - Same for the over.
   - Net winning users (under minus over) at or above N, with no sharp bet on the over → under.
   - Net winning users at or above N the other way, with no sharp bet on the under → over.
7. **Sharp one side, N winning users the other:** clear the tally, no move.
8. **No trigger, but we have cut a price** (`ours` and `side` set) and a comp exists at our line: if the comp mean on that side is now more than 0.02 below our price and at or above the floor, follow it down to the comp. Never follow up.
9. **No trigger:** stop.
10. **Comps first.** Work out the comps' main line: the half line most books are on. On a tie, our line wins if it is one of the tied lines; otherwise there is no main line.
    - If the main line differs from ours and the bets are on the side our line favours (over when our line is below the comps, under when above): **match the comps**. New line is the main line; the bet side's price is the comp mean at that line. If that price is under the floor, flag for a trader instead.
    - If the main line differs from ours, the bets are on the other side, and no comp sits at our line: flag for a trader.
11. **Comps split with none at our line:** flag for a trader.
12. **Already stepped on the other side:** clear the tally, no move.
13. **Three steps used:** flag "line step due, needs a trader".
14. **Price step.** Target = comp mean on the bet side at our line minus the step for `steps + 1` (or the fallback step off our own price when there are no comps).
    - Never lengthen the bet side: cap the target at our current price.
    - Apply the floor.
    - Arbitrage guard: the other side's implied probability after the tool rebalances is `1.064 − 1/target`. Raise the target one cent at a time until that plus `1 / best comp price on the bet side` is at least 1.005, or the target reaches our current price.
    - If the result is less than 0.015 below our current price, count the step as taken and make no change.
15. **Split comps override.** If step 14 produced a price step, and 2 or more comps sit at a line on the bet side (lower for unders, higher for overs) and at least as many as sit at our line: make it a line move to that line at its comp mean price instead, provided that price is at or above the floor.

After a move: record `ours`, add to `steps` (price step) or reset `steps` (line move), clear the tally.

## 5. Making a change

In this order, stopping on any failure:

1. If `autoLine` is true: `setAutoLine(stackId, false)`.
2. For a line move up, if the new line is above the single projection (`manualSS`, else `calculated`): `setProjections(id, newLine, "single")` and confirm `projection.manualSS` came back at or above the new line. The tool refuses a line above the single projection ("Over/Under average should be equal or less than ...").
3. For a line move: `setProjections(id, newLine, "over-under")` and confirm `line` came back as asked. Prices do not change when the line changes.
4. `setPrices(id, value, type)` where `type` is `"first"` for the under and `"second"` for the over. The tool sets the other side.

If step 2 or 3 does not come back as asked, switch to watch only.

## 6. Alerts (no changes made)

### 6.1 SS exposure

Every 30 seconds, take pending single SS bets from the last 7 days and group by league, game, player and statistic. Exposure per bet is `exchanged.USD.exposure`, else `amount × (odds − 1)`. Alert when the group total passes its level: NFL touchdowns $10,000; NFL any other statistic $5,000; NBA $3,000; all other sports $2,000. Alert again each time it grows a further 25%. Show the amount per level (`statisticValue`), bets, users, stake, and the part from sharp or winning users. Drop the alert when the bets settle.

### 6.2 Comps moved

For each active O/U market with Auto Trade off: when our line is first seen or changes, store the comps' line at that moment as the baseline. Alert when the comps' line differs from both our line and the baseline. One book moving out of several does not count. Clear when our line equals the comps, the comps return to the baseline, Auto Trade is turned back on, or the market goes inactive. Reason: once Auto Trade is off the tool stops following comps, and nobody notices they have moved until a rush of bets arrives.

**No alert when we are off the comps on purpose.** A trader who takes a lot of under money at 29.5 and drops to 28.5, the lowest comp, has not been left behind by the comps; they are below them deliberately. Do not alert when all three hold:

1. The betting has been on one side. Side = whichever has more sharp plus winning users (`sharpUsers` + `winningUsers`); if those are level, the side whose stake (`wager`) is at least double the other's; otherwise no side.
2. Our line is on the protective side of the comps' line: below it when the betting is on the under, above it when on the over.
3. We are still inside the comps: at least one enabled comp is at our line or lower (under case), or at our line or higher (over case).

Log it once as a no-move decision with the reason. Still alert when the comps pass us on the side being bet (betting on the under and the comps drop below us), when every comp has moved off to the far side of us, or when there is no betting to explain the gap.

## 7. Worked cases (all in `test/rules.test.js`)

| Case | Situation | Correct action |
| --- | --- | --- |
| Step | NHL, comps at our line under 1.90, 3 winning users on the under | Under to 1.83 (step 1) |
| Steps 2 and 3 | Comp under 2.10, further triggers on the under | Under to 2.00, then 1.92 |
| Zero projection | Single projection set to 0 | No adjustment; one alert to a trader |
| Woll | Our line 22.5, two enabled comps at 23.5, the only 22.5 comp disabled, winners on the over | Line to 23.5, over at the comp mean. A price cut at 22.5 was the wrong move |
| Beringer | Our line 5.5, comps two at 5.5 and two at 4.5, winners on the under | Line to 4.5, under at the 4.5 comp mean |
| Rush | 5 under bets inside 30 seconds, no sharp or winning users | One price step |
| Coby White | Ours 28.5, Auto Trade off, 4 winning users on the under; FanDuel and DraftKings 28.5; Pinnacle, Bovada and BetMGM 29.5 | No comps-moved alert: under money, we are below the comps, comps still at our line |
| Trader change | Trader moves the price with Auto Trade off | No move for 5 minutes, tally cleared |
| Three steps | Three steps already taken, more winners | Flag for a trader |

## 8. Known gaps and open questions

- **Counts for leagues Jason has not named** (soccer, NBL, CBA, ACB and any new league) use the default of 3. Confirm, or set them on the settings page.
- **League codes for NBL and CBA** in the O/U report and Bet Activity have not been seen in data yet. EuroLeague is `ebl` / `EBL` and ACB is `acb`.
- **Soccer O/U** may not currently be offered. The rules apply unchanged if it is.
- **The rush rule counts bets, not money.** Six bets totalling $67 moved a price 17 cents on 14 Dec. A minimum stake is not yet agreed.
- **A single step can be large** when our price starts above the comp (20 cents seen). A cap on one step is not yet agreed.
- **Traders move lines more often than these rules do**, especially late in the day as exposure builds. An exposure trigger is not yet designed.
- **Total line movement ranges** Jason gave (for example NHL shots 0 to 1, basketball points 1 to 2) are not enforced in code. Past the normal range the intent is: flag, and go further only if comps do.
- **The O/U report lists only markets with bets**, so comps-moved alerts miss markets with no bets yet.
- **Game props** are wanted later. They have no comps, so no rules exist yet.
- **NBA injury news** is handled by traders. Auto-deactivation on about 10 bets in 30 seconds also stays with traders.

## 9. What the trading team needs to control without a developer

### 9.1 Settings page

Like Wizard Calc Settings. Every value below should be editable by a trading admin, take effect without a deploy, and record who changed it and when.

| Setting | Scope | Current value |
| --- | --- | --- |
| Mode: Off, Watch, Trade | Per league, plus one master switch | Watch |
| Trigger count N | Per league, with a default for unlisted leagues | Section 3 |
| Price steps 1, 2, 3 | Global, with an optional per-league override | 0.07, 0.10, 0.18 |
| Fallback steps (no comps) | Global | 0.10, 0.06, 0.04 |
| Price floor | Global | 1.60 |
| Maximum single step | Global | Not set yet |
| Rush: bets, window, freshness, minimum stake | Global, with an optional per-league override | 5 bets, 30 s, 90 s, no minimum yet |
| Trader cooldown | Global | 5 minutes |
| Moves per hour cap | Global | 40 |
| SS exposure alert levels | Per league and statistic | Section 6.1 |
| Comps used | Already set per sport in TT | Enabled comps only |
| League groups for filters | Global Basketball = EuroLeague, NBL, CBA, ACB | |

### 9.2 Decision log

Every decision, including decisions not to move, with: time, market, mode, our line and prices before and after, each enabled comp's line and prices at that moment, sharp and winning-user counts and stakes per side, whether a rush was counted, the step number, and the reason in plain words. Filter by league, market, and outcome (moved, would move, flagged, no move). This is how the rules get corrected: every rule change so far came from looking at one decision and seeing it was wrong.

### 9.3 Watch mode stays

Watch (log what it would do, change nothing) must remain available per league after launch, so new settings can be tried on live activity before they change prices.

### 9.4 Changing the logic itself

New rules are prototyped in this repo in Watch mode, then handed over as a change to this file plus a new worked case in `test/rules.test.js`.

## 10. What would be simpler inside TT

- Read comps, bets and markets from their sources directly instead of polling three reports.
- React to each bet as it arrives instead of on a 12 to 15 second loop.
- Keep per-market state and the audit trail in the database.
- Give each bet a winning-user flag at write time.
- Make line plus price one atomic change.
- One instance by design, with a Watch / Trade switch and per-sport ticks in the UI.
