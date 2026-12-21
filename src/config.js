// All settings in one place. Trading numbers are the ones in the Trading Bot bookmark v1.15.
const env = process.env;
const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);

export const CFG = {
  backend: {
    origin: 'https://trading-tool-v2-us.digitalsportstech.com',
    // Trader accounts sign in at the trading tool shell; its token also authorises the v2 API.
    shellLogin: 'https://tt-us-x234525.digitalsportstech.com/api/user-process-auth',
    graphql: 'https://trading-tool-v2-us.digitalsportstech.com/graphql',
    betActivity:
      'https://trading-tool-v2-us.digitalsportstech.com/api/proxy/post?url=https://custom-markets.digitalsportstech.com/api/trading-reports/bet-activity',
    email: env.DST_EMAIL || '',
    password: env.DST_PASSWORD || '',
    // The token lasts 48 hours; sign in again a little before that.
    reloginBeforeMs: 60 * 60 * 1000,
  },
  slack: {
    token: env.SLACK_BOT_TOKEN || '',
    signingSecret: env.SLACK_SIGNING_SECRET || '',
    channel: env.SLACK_CHANNEL_ID || '',
    approver: env.SLACK_APPROVER_ID || '',
    admins: list(env.SLACK_ADMIN_IDS),
    // Slack user IDs who may give the agent tasks by @mention or DM. Admins always can.
    traders: list(env.SLACK_TRADER_IDS),
  },
  // The Slack front door: a message to the agent is handed to Claude, which picks one of the agent's tools.
  anthropic: {
    key: env.ANTHROPIC_API_KEY || '',
    model: env.ANTHROPIC_MODEL || 'claude-sonnet-5-6',
    maxTurns: 8,
    maxTokens: 1500,
  },
  // BACKEND_ENABLED=false runs the Slack front door without signing in to the trading tool.
  backendEnabled: env.BACKEND_ENABLED !== 'false',
  // Names people type for a league -> the league code in the O/U report.
  leagueAlias: { ncaaf: 'ncaafb', cfb: 'ncaafb', ncaab: 'ncaamb', cbb: 'ncaamb', euro: 'ebl', euroleague: 'ebl', 'acb spain': 'acb', 'cba china': 'cba' },
  dataDir: env.DATA_DIR || './data',
  port: Number(env.PORT || 3000),
  tz: 'America/New_York',
  briefTime: env.BRIEF_TIME || '08:10',
  startMode: ['watch', 'ask', 'trade'].includes(env.START_MODE) ? env.START_MODE : 'watch',
  postWould: env.POST_WOULD_MOVES !== 'false',
  traderEnabled: env.TRADER_ENABLED !== 'false',
  // Local stopgap run on a computer: no public URL, so no Slack commands or buttons. Watch mode only.
  local: env.LOCAL === 'true',

  trader: {
    // net winning users on one side for a step; ba = league code in Bet Activity
    leagues: {
      nhl: { n: 3, ba: 'NHL' },
      ncaamb: { n: 3, ba: 'NCAAMB' },
      ebl: { n: 3, ba: 'EBL' },
      wnba: { n: 3, ba: 'WNBA' },
      mlb: { n: 3, ba: 'MLB' },
      nba: { n: 4, ba: 'NBA' },
      ncaafb: { n: 4, ba: 'NCAAFB' },
      nfl: { n: 5, ba: 'NFL' },
    },
    // Every other league in the O/U report (soccer, NBL, CBA, ACB and so on) is traded at defaultN.
    defaultN: 3,
    steps: [0.07, 0.1, 0.18], // cents below the comp at steps 1, 2, 3 (Jason, 21 Dec 2026)
    // Leagues that are switched together as one filter.
    groups: { 'global-basketball': ['ebl', 'nbl', 'cba', 'acb'] },
    fallbackStep: [0.1, 0.06, 0.04], // off our own price when there is no comp
    floor: 1.6,
    book: 1.064,
    listEveryMs: 12_000,
    betEveryMs: 15_000,
    betOverlapMs: 180_000,
    winnersRefreshMs: 30 * 60_000,
    traderCooldownMs: 5 * 60_000,
    maxMovesPerHour: 40,
    maxErrors: 3,
    rush: { n: 5, ms: 30_000, freshMs: 90_000 },
    ss: {
      everyMs: 30_000,
      days: 7,
      def: 2000,
      regrow: 0.25,
      limits: { NFL: { def: 5000, touchdowns: 10000 }, NBA: { def: 3000 } },
    },
    // Ask mode: how long an approval stays valid
    askTtlMs: 5 * 60_000,
    comps: [
      'bet365', 'betmgm', 'bovada', 'draftkings', 'fanduel', 'nextbet', 'pinnacle', 'pointsbet',
      'fanatics', 'unibet', 'espnbet', 'sportsbet_au', 'beteasy_au', 'betvictor', 'betano',
    ],
  },
};

export function missingConfig() {
  const m = [];
  if (CFG.backendEnabled && !CFG.backend.email) m.push('DST_EMAIL');
  if (CFG.backendEnabled && !CFG.backend.password) m.push('DST_PASSWORD');
  if (!CFG.slack.token) m.push('SLACK_BOT_TOKEN');
  if (!CFG.slack.signingSecret && !CFG.local) m.push('SLACK_SIGNING_SECRET');
  if (!CFG.slack.channel) m.push('SLACK_CHANNEL_ID');
  if (!CFG.slack.approver) m.push('SLACK_APPROVER_ID');
  if (!CFG.slack.admins.length && !CFG.local) m.push('SLACK_ADMIN_IDS');
  return m;
}
