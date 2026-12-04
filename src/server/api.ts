import { enqueueRequest, getRequest, listRequests, type AgentRequest } from '../core/requests';
import { engineVersion } from '../core/version';
import { recordOperatorCommand } from '../features/alertLog';
import { listLessons, reviewLesson } from '../journal/lessons';
/** Local dashboard and operator API. Listens on this computer only; there is one user, so no login. */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { modelUsage, modelBudgetStatus, saveAiSettings, aiSettings } from '../core/modelBudget';
import { aiConnectionStatus, saveAiConnection } from '../core/aiConnection';
import { llmUsage, llmUsageForDay } from '../review/llmUsage';
import { candidates, signalScorecard, saveLearningSettings, triggerLearning, learningRuns, rollbackLearning } from '../learning/loop';
import { serviceStatus } from './status';
import { getPolicySnapshot, saveStrategy } from '../policy/load';
import { readPolicyChanges, recordDashboardSave } from '../policy/mutate';
import { signalTally } from '../strategy/signals';
import { getState } from '../state/state';
import { listRecords, readRecord } from '../core/storage';
import { canonicalSymbol } from '../core/symbols';
import { collectBars } from '../collect/barSource';
import { isPresent } from '../collect/types';
import { getAnalystRaw, type Timeframe } from '../collect/yahoo';
import type { VenueSession } from '../collect/marketCalendar';
import { badgeSession, nightSession, type MarketSession } from '../core/time';
import { getFundamentals } from '../collect/fundamentals';
import { DECISION_PATH_KINDS, decisionPath, mapAnalystView, resolveCompositeMin, resolveRsiEntryMin, scoreBreakdown, tickerMetrics, type AnalystView, type LatestDecision, type TickerMetrics } from '../collect/tickerMetrics';
import { IEX_QUOTE_NOTE } from '../collect/decisionContext';
import { latestDecisionPerSymbol, latestRiskReadings } from '../journal/decisionLookup';
import { signalsIn, signalWeights } from '../signals/registry';
import type { Policy } from '../policy/types';
import type { Regime } from '../macro/regime';
import { getCachedRegime } from '../macro/regime';
import { confirmProtection, clearUnplacedProtection } from '../strategy/protectionIntent';
import { adoptHolding, AdoptRefused } from '../strategy/adopt';
import http from 'http';
import { URL } from 'url';
import { config } from '../core/config';
import { logger } from '../core/logger';
import { automationSummary } from '../core/automation';
import { listOrders, pendingOrders } from '../core/orders';
import { getLastTick } from '../features/lastTick';
import { heartbeatCadenceMs } from '../features/detectors/heartbeat';
import { getPolicy } from '../policy/load';
import { scorecard } from '../review/metrics';
import { lessonOutcomes } from '../review/lessonOutcomes';
import { planOutcomes } from '../review/planOutcome';
import { benchmarkChart } from '../review/benchmark';
import { activityHistory, savedPositionContext, savedRequestDetails } from '../review/activity';
import { textPage } from '../agents/savedResults';
import { startResearch, researchStatus } from '../agents/researcher';
import { readEvidence } from '../journal/evidence';
import { retentionSettings, saveRetentionSettings, type RetentionSettings } from '../journal/retention';
import type { Source } from '../collect/research';
import type { Trader } from '../agents/trader';
import type { FeedEntry, HeadlessUI } from '../ui/headless';

/** Request bodies here are a reason string or a chat line — anything bigger is a mistake or an attack. */
const MAX_BODY_BYTES = 64 * 1024;
const MAX_FEED_LIMIT = 1000;
const DEFAULT_FEED_LIMIT = 200;
/** Keeps proxies and load balancers from closing an idle event stream. */
const SSE_HEARTBEAT_MS = 25_000;
/** Unsent bytes after which a stream client is treated as gone. */
const MAX_STREAM_BACKLOG_BYTES = 4 * 1024 * 1024;
/** Equity points kept for the live chart — at one tick a minute, well over a trading day. */
const EQUITY_HISTORY_POINTS = 1500;
/** Every request is made by the one local user. */
const OPERATOR = 'operator';

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

type Handler = (ctx: Ctx) => unknown | Promise<unknown>;

interface Ctx {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  params: Record<string, string>;
  body: () => Promise<Record<string, unknown>>;
}

interface Route {
  method: string;
  path: string;
  pattern: RegExp;
  keys: string[];
  handler: Handler;
}

export interface ApiServerDeps {
  ui: HeadlessUI;
  /** The standalone engine serves API routes only; the web process owns assets. */
  serveWeb?: boolean;
  trader: Trader;
  messageService?: (text: string, actor: string) => AgentRequest;
}

export interface ApiServer {
  close(): Promise<void>;
  address(): ReturnType<http.Server["address"]>;
}

/**
 * Start the API on 127.0.0.1. The Host check stops a web page from reaching it through a
 * DNS name that points here; the Origin check stops another site from posting to it.
 */
export function startApiServer(deps: ApiServerDeps): ApiServer {
  const { port } = config.api;
  // In memory only: the chart shows this run of the app, not the account's whole history.
  const equityHistory: Array<{ at: string; equity: number }> = [];
  const recordEquity = (): void => {
    const tick = getLastTick();
    if (tick?.account?.equity == null || tick.account.stale || equityHistory.at(-1)?.at === tick.tickAt) return;
    equityHistory.push({ at: tick.tickAt, equity: tick.account.equity });
    if (equityHistory.length > EQUITY_HISTORY_POINTS) equityHistory.shift();
  };
  recordEquity();
  const unsubscribeEquity = deps.ui.subscribeTicks(recordEquity);
  const routes = buildRoutes(deps, equityHistory);
  liveRoutes = routes;
  const streams = new Set<http.ServerResponse>();

  const server = http.createServer((req, res) => {
    void handle(req, res).catch((err) => {
      logger.error(`[API] unhandled error: ${err?.message ?? String(err)}`);
      if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
      else res.end();
    });
  });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const bound = (server.address() as { port: number }).port;
    const origins = [`http://127.0.0.1:${bound}`, `http://localhost:${bound}`];
    if (!origins.includes('http://' + (req.headers.host ?? ''))) { sendJson(res, 403, { error: `Open the dashboard at http://127.0.0.1:${bound}` }); return; }
    if (req.method !== 'GET' && req.headers.origin && !origins.includes(req.headers.origin)) { sendJson(res, 403, { error: 'Wrong origin' }); return; }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    res.setHeader('Referrer-Policy', 'no-referrer');
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (deps.serveWeb !== false && req.method === 'GET' && ['/', '/dashboard.js', '/dashboard.css', '/favicon.svg'].includes(url.pathname)) {
      const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
      res.writeHead(200, { 'Content-Type': file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : file.endsWith('.svg') ? 'image/svg+xml' : 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(path.join(__dirname, '../../web', file))); return;
    }
    const match = matchRoute(routes, req.method ?? 'GET', url.pathname);
    if (!match) {
      sendJson(res, 404, { error: `no route ${req.method} ${url.pathname}` });
      return;
    }
    // The stream holds its response open, so it is handled here rather than as a JSON route.
    if (url.pathname === '/api/stream') {
      if (streams.size >= 50) { sendJson(res, 429, { error: 'Too many open streams' }); return; }
      openStream(req, res, url, deps.ui, streams);
      return;
    }

    try {
      const result = await match.route.handler({
        req,
        res,
        url,
        params: match.params,
        body: () => readJsonBody(req),
      });
      sendJson(res, res.statusCode, result);
    } catch (err: any) {
      if (err instanceof HttpError) sendJson(res, err.status, { error: err.message });
      else throw err;
    }
  }

  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.on('error', (err) => {
    logger.error(`[API] server error: ${err.message}`);
    throw err;
  });
  server.listen(port, '127.0.0.1', () => {
    logger.info(`[API] dashboard at http://127.0.0.1:${(server.address() as { port: number }).port}`);
  });

  return {
    address: () => server.address(),
    close: () =>
      new Promise<void>((resolve) => {
        unsubscribeEquity();
        if (liveRoutes === routes) liveRoutes = null;
        for (const s of streams) s.end();
        server.close(() => resolve());
        server.closeIdleConnections();
      }),
  };
}

// ── In-process reads for the assistant ──────────────────────────────────────

/** The running server's routes, so the account assistant can read anything the dashboard can. */
let liveRoutes: Route[] | null = null;

/**
 * The stock page's "How this decision is made" (T-142): the ticker's signals, today's minimum,
 * the chase filter, the trader's latest risk reading and decision, put in order. Display only.
 */
function tickerDecisionPath(m: TickerMetrics, policy: Policy, regime: Regime | null) {
  const tick = getLastTick(), key = canonicalSymbol(m.symbol);
  const row = tick ? Object.values(tick.watchlist).find(r => canonicalSymbol(r.symbol) === key) ?? null : null;
  const breakdown = scoreBreakdown(m.trend.signals, { compositeMin: m.trend.compositeMin, rsiEntryMin: m.momentum.rsiEntryMin, regime });
  const { riskFit, plan } = latestRiskReadings(m.symbol);
  const [latest] = latestDecisionPerSymbol([m.symbol], { kinds: DECISION_PATH_KINDS }) as unknown as LatestDecision[];
  return decisionPath({
    symbol: m.symbol, breakdown, rsi: m.momentum.rsi, reversal: m.reversal,
    notScored: m.indicatorSource == null ? `not enough daily price history (needs ${policy.strategy.minBars} sessions)` : null,
    riskFit, plan, minRewardRisk: policy.risk.minRewardRisk ?? null,
    quote: { price: m.price, source: m.priceSource, stale: m.priceStale, staleReason: row?.staleReason ?? null,
      note: config.broker === 'alpaca' ? `Bid/ask the trader reads: ${IEX_QUOTE_NOTE}` : null },
    latestDecision: latest ?? null,
  });
}

/** One line per readable route, for the assistant's endpoint list. Unlisted GET routes are still readable. */
const ROUTE_DOCS: Record<string, string> = {
  '/api/status': 'Service health, AI calls used today and the daily limit, trader/assistant/researcher state, market session, account, portfolio totals.',
  '/api/terminal': 'What the terminal client shows: snapshot, model usage, last tick, pending orders, recent feed. ?after=SEQ for newer feed lines.',
  '/api/positions': 'Broker positions from the last tick, each marked managed or not.',
  '/api/positions/:symbol/review': 'Saved context for one symbol: reviews, research, decisions.',
  '/api/evidence/:id': 'One saved observation. ?offset=&limit= pages the data.',
  '/api/tool-receipts/:id': 'One saved tool call with its input and paged result.',
  '/api/tool-output/:id': 'One saved tool call, whole input and output.',
  '/api/source-text/:id': 'Saved original text of a research source, paged.',
  '/api/agent-requests/:id': 'One agent request with its saved details.',
  '/api/price-history': 'Price bars. ?symbol=AAPL&timeframe=5Min|15Min|1Hour|1Day.',
  '/api/ticker-metrics': 'Where one ticker stands: 52-week range, returns, moving averages, the trader\'s indicators, fundamentals, analyst ratings and targets, and decisionPath: how its signals lead to the trader\'s buy or skip (each signal\'s score, weight and share of the Score, today\'s minimum and market regime, each check passed or failed, the trader\'s latest decision with its whole reason). ?symbol=AAPL.',
  '/api/equity-history': 'Account equity points recorded since the engine started.',
  '/api/watchlist': 'Watchlist rows from the last tick, each with its Score broken down by signal (score × weight) and whether it meets today\'s minimum; plus today\'s minimum with its market regime, and the current signal weights.',
  '/api/orders': "The agent's orders. ?status=open|all.",
  '/api/activity-history': 'Searchable history. ?type=all|decision|fill|event&q=TEXT&offset=&limit= (max 100).',
  '/api/events': 'Pending events and recent activity.',
  '/api/llm-usage': 'AI model usage history: calls, tokens and cost per day, per agent and per model. ?days=N.',
  '/api/llm-usage/day': 'AI model usage for one day, call by call. ?day=YYYY-MM-DD.',
  '/api/scorecard': 'Closed round-trip statistics. ?days=N.',
  '/api/lesson-outcomes': 'Did each lesson help: closed round trips entered with the lesson shown, without it, and citing it, with caveats about small samples. ?days=N.',
  '/api/plan-outcomes': 'HYPOTHETICAL grade of the trader\'s skips: each skipped/waited candidate with an entry plan replayed on daily bars (target first, stop first, or marked after N sessions) in R, against the trades actually taken; summary of count, win rate and average R, skipped vs taken and by skip reason, with a not-evidence note below about 20. ?days=N&symbol=&horizon=N&roundTripCostBps=N&limit=N.',
  '/api/benchmark-chart': 'Account equity against benchmarks, as % change per session, with return, Sharpe, volatility and drawdown for each. ?days=N&symbols=SPY,QQQ (up to 5).',
  '/api/feed': 'The activity feed. ?tail=N for the newest N, or ?after=SEQ&limit=N.',
  '/api/commands': 'Slash commands the operator can run.',
  '/api/agent-commands': 'Every agent request (trader, assistant, researcher) with status and result.',
  '/api/lessons': 'Saved lessons, active and inactive.',
  '/api/settings/ai': 'AI daily call limit and how much of it is used.',
  '/api/settings/retention': 'How many days old scan snapshot files and tool-call receipts are kept before the daily cleanup deletes them.',
  '/api/settings/ai-connection': 'The LLM server, provider and model in use, the reasoning effort, and where the key comes from (never the key itself).',
  '/api/strategy': 'The full saved strategy settings and playbook, with its hash.',
  '/api/policy-changes': 'Settings change history, newest first: when, version, what changed, the reason given and who saved it (assistant or dashboard). ?limit=N (default 50).',
  '/api/settings/prompts': 'The exact system prompt each agent gets right now.',
  '/api/broker-orders': 'Orders resting at the broker from the last tick.',
  '/api/learning/code': 'The code of one model-written signal. ?id=sig-…',
  '/api/learning/runs': 'History of learning runs and operator rollbacks, newest first: weights before and after, each signal\'s recent IC and t, and why each weight moved. ?limit=N (default 50).',
  '/api/learning': 'Learning layer: how well each signal (built-in and model-written) predicted next-week returns, current weights, idea statuses and recent changes; realTrades.byLearningRun = real closed trades grouped by the learning run live at entry (trades, win rate, average return after costs, run date; untagged = "before tagging").',
};

/** The readable routes, with what each returns. The live stream is left out: it never ends. */
export function appEndpoints(): { available: boolean; endpoints: Array<{ path: string; returns: string }> } {
  if (!liveRoutes) return { available: false, endpoints: [] };
  const endpoints = liveRoutes.filter(r => r.method === 'GET' && r.path !== '/api/stream')
    .map(r => ({ path: r.path, returns: ROUTE_DOCS[r.path] ?? 'No description.' }));
  return { available: true, endpoints };
}

/** Run one GET route in-process, exactly as the dashboard would get it. */
export async function readAppEndpoint(pathAndQuery: string): Promise<unknown> {
  if (!liveRoutes) return { ok: false, error: 'The engine API is not running in this mode, so dashboard data cannot be read.' };
  const url = new URL(pathAndQuery.startsWith('/') ? pathAndQuery : '/' + pathAndQuery, 'http://localhost');
  if (url.pathname === '/api/stream') return { ok: false, error: '/api/stream is a live stream; read /api/feed instead.' };
  const match = matchRoute(liveRoutes, 'GET', url.pathname);
  if (!match) return { ok: false, error: `No route GET ${url.pathname}. Read get_app_endpoints for the list.` };
  try {
    return await match.route.handler({ req: undefined as never, res: undefined as never, url, params: match.params,
      body: async () => { throw new HttpError(400, 'GET routes take no body'); } });
  } catch (err: any) {
    return { ok: false, status: err instanceof HttpError ? err.status : 500, error: err?.message ?? String(err) };
  }
}

// ── Routes ───────────────────────────────────────────────────────────────────

/**
 * The web header badge text: `core/time.ts`'s `badgeSession` answer put into words, so the web
 * and the terminal badge always agree. `venue` is the broker's session (null when unknown);
 * `session` is the tick's clock guess.
 */
export function marketLabel(venue: VenueSession | null, session: string | null, now: Date = new Date()): string {
  const badge = badgeSession(venue, session as MarketSession | null, now);
  if (badge === 'open') return 'Market open';
  if (badge === 'premarket' || badge === 'afterhours') return 'Extended hours';
  if (badge === 'closed') return nightSession(now) ? 'Night session: market trades, this app does not (resumes 04:00 ET)' : 'Market closed';
  return 'Market session unavailable';
}

function buildRoutes({ ui, trader, messageService }: ApiServerDeps, equityHistory: ReadonlyArray<{ at: string; equity: number }>): Route[] {
  const routes: Route[] = [];
  const instanceId = crypto.randomUUID();
  const priceHistoryCache = new Map<string, { until: number; result: Promise<unknown> }>();
  const tickerMetricsCache = new Map<string, { until: number; result: Promise<TickerMetrics> }>();
  const add = (method: string, path: string, handler: Handler): void => {
    const keys: string[] = [];
    const pattern = new RegExp(
      '^' + path.replace(/:([a-zA-Z]+)/g, (_, k) => {
        keys.push(k);
        return '([^/]+)';
      }) + '$',
    );
    routes.push({ method, path, pattern, keys, handler });
  };

  /** When the heartbeat next wakes the trader: the last beat plus the cadence for this tick. */
  const nextCheck = (tick: ReturnType<typeof getLastTick>) => {
    const last = getState().eventCooldowns.heartbeat, everyMs = tick ? heartbeatCadenceMs(tick, getPolicy()) : null;
    return { nextCheckAt: last && everyMs ? new Date(Date.parse(last) + everyMs).toISOString() : null, checkEveryMs: everyMs };
  };
  /** Work one agent asked another for, newest first; the Live page animates each one between agent cards. */
  const recentHandoffs = () => listRequests(30).filter(r => r.parentId).slice(0, 10).map(r => {
    const parent = getRequest(r.parentId!);
    return { id: r.id, from: parent?.role ?? null, to: r.role, status: r.status, symbol: r.symbol ?? null,
      text: r.text.slice(0, 200), createdAt: r.createdAt };
  }).filter(h => h.from && h.from !== h.to);

  // Read-only projection for the terminal client. The client never opens account storage.
  add('GET', '/api/terminal', ({ url }) => {
    const after = url.searchParams.has('after') ? parseNonNegativeInt(url.searchParams.get('after'), 0, 'after') : null;
    const entries = after == null
      ? listRecords<FeedEntry>('activity', { desc: true, limit: 200 }).reverse().map(r => ({ ...r.value, seq: r.seq }))
      : ui.feedAfter(after, 200);
    return { instanceId, snapshot: { ...ui.snapshot(), usage: modelUsage(), tick: getLastTick() ?? ui.snapshot().tick,
      actions: pendingOrders() }, health: serviceStatus(), entries };
  });

  add('GET', '/api/status', () => {
    const snap = ui.snapshot();
    const tick = getLastTick();
    return {
      health: serviceStatus(),
      usage: modelUsage(),
      aiBudget: modelBudgetStatus(),
      env: snap.env,
      automation: automationSummary(),
      trader: { ...trader.status, lane: snap.traderLane, cycle: snap.cycle, ...nextCheck(tick) },
      assistant: { lane: snap.assistantLane },
      researcher: researchStatus(),
      handoffs: recentHandoffs(),
      market: { open: snap.venueSession ? snap.venueSession !== 'closed' : null, session: tick?.session ?? null, night: nightSession(), label: marketLabel(snap.venueSession, tick?.session ?? null) },
      account: tick?.account ?? null,
      portfolio: tick?.portfolio ?? null,
      positionCount: tick && !tick.positionsStale ? Object.keys(tick.positions).length : null,
      openActions: pendingOrders().length,
      pendingEvents: snap.events.length,
      policyVersion: tick?.policyVersion ?? null,
      lastTickAt: tick?.tickAt ?? null,
      engine: engineVersion(),
    };
  });

  add('GET', '/api/positions', () => {
    const tick = getLastTick();
    return {
      lastTickAt: tick?.tickAt ?? null,
      available: !!tick && !tick.positionsStale,
      error: tick?.positionsError ?? (!tick ? 'Waiting for account data' : null),
      positions: tick && !tick.positionsStale ? Object.values(tick.positions).map(p => ({ ...p,
        managed: !!getState().positionSnapshots[canonicalSymbol(p.symbol)] })) : null,
    };
  });

  const reviewSymbol = (raw: string): string => {
    const symbol = raw.trim().toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9./-]{0,19}$/.test(symbol)) throw new HttpError(400, 'A valid ticker is required');
    return canonicalSymbol(symbol);
  };
  add('GET', '/api/positions/:symbol/review', ({ params }) => savedPositionContext(reviewSymbol(params.symbol)));
  add('POST', '/api/positions/:symbol/review', ({ params }) => {
    // The research worker takes the ticker as written ("BRK.B"); data sources don't know "BRKB".
    let request;
    try { request = startResearch(params.symbol, OPERATOR); }
    catch (err: any) { throw new HttpError(/valid ticker/.test(err.message) ? 400 : 409, err.message); }
    return { accepted: true, requestId: request.id, status: request.status };
  });

  const savedPage = (value: string, url: URL) => {
    try { return textPage(value, parseNonNegativeInt(url.searchParams.get('offset'), 0, 'offset'),
      parseNonNegativeInt(url.searchParams.get('limit'), 3000, 'limit')); }
    catch (err: any) { if (err instanceof HttpError) throw err; throw new HttpError(400, err.message); }
  };
  add('GET', '/api/evidence/:id', ({ params, url }) => {
    const row = readEvidence(params.id);
    if (!row) throw new HttpError(404, 'This observation was not found');
    return { id: row.id, tool: row.tool, symbol: row.symbol, source: row.source,
      recordedAt: row.recordedAt, asOf: row.asOf, ...savedPage(JSON.stringify(row.data, null, 2), url) };
  });
  add('GET', '/api/tool-receipts/:id', ({ params, url }) => {
    const row = readRecord<any>('tool-calls', params.id);
    if (!row) throw new HttpError(404, 'This tool receipt was not found');
    return { id: params.id, name: row.name, input: row.input, requestId: row.requestId,
      startedAt: row.startedAt, finishedAt: row.finishedAt, resultSaved: row.result !== undefined,
      ...savedPage(row.result ?? 'No result was recorded. Inspect linked action outcomes before retrying.', url) };
  });
  // Unpaged, for expanding a feed line; the feed keeps only the receipt id.
  add('GET', '/api/tool-output/:id', ({ params }) => {
    const row = readRecord<{ input?: unknown; result?: string }>('tool-calls', params.id);
    if (!row) throw new HttpError(404, 'This tool receipt was not found');
    return { input: row.input ?? null, output: row.result ?? null };
  });
  add('GET', '/api/source-text/:id', ({ params, url }) => {
    const row = readRecord<Source>('sources', params.id);
    if (row?.text === undefined) throw new HttpError(404, 'Original source text has not been saved');
    return { id: params.id, fetchedAt: row.fetchedAt, ...savedPage(row.text, url) };
  });
  add('GET', '/api/agent-requests/:id', ({ params }) => {
    const request = savedRequestDetails(params.id);
    if (!request) throw new HttpError(404, 'This agent request was not found');
    return request;
  });

  // Read-only chart data. Short-lived, bounded caching also coalesces concurrent requests.
  add('GET', '/api/price-history', ({ url }) => {
    const symbol = (url.searchParams.get('symbol') ?? '').trim().toUpperCase();
    const timeframe = url.searchParams.get('timeframe') ?? '1Day';
    if (!/^[A-Z0-9][A-Z0-9./-]{0,19}$/.test(symbol)) throw new HttpError(400, 'A valid ticker is required');
    if (!['5Min', '15Min', '1Hour', '1Day'].includes(timeframe)) throw new HttpError(400, 'Unsupported chart interval');
    const key = `${symbol}:${timeframe}`, cached = priceHistoryCache.get(key);
    if (cached && cached.until > Date.now()) return cached.result;
    const result = (async () => {
      try {
        const observation = await collectBars(symbol, 120, timeframe as Timeframe);
        if (!isPresent(observation)) return { symbol, timeframe, available: false, bars: [], error: 'Price history is unavailable from the market-data providers.' };
        const bars = [...new Map(observation.value.filter(b =>
          Number.isFinite(Date.parse(b.t)) && [b.o,b.h,b.l,b.c].every(n => Number.isFinite(n) && n > 0) &&
          Number.isFinite(b.v) && b.v >= 0 && b.h >= Math.max(b.o,b.c) && b.l <= Math.min(b.o,b.c) && b.h >= b.l
        ).map(b => [Date.parse(b.t), b])).values()].sort((a,b) => Date.parse(a.t)-Date.parse(b.t)).slice(-120);
        return { symbol, timeframe, available: bars.length > 0, bars, source: observation.source,
          asOf: bars.at(-1)?.t ?? null, fetchedAt: observation.fetchedAt, stale: observation.stale,
          ...(bars.length ? {} : { error: 'No usable price bars are available.' }) };
      } catch {
        return { symbol, timeframe, available: false, bars: [], error: 'Price history could not be loaded. Try again shortly.' };
      }
    })();
    if (priceHistoryCache.size >= 64) priceHistoryCache.delete(priceHistoryCache.keys().next().value!);
    priceHistoryCache.set(key, { until: Date.now() + 60_000, result });
    return result;
  });

  // The stock page's numbers. Bars, fundamentals and analyst data fail independently: one
  // missing source costs its own section, never the page.
  add('GET', '/api/ticker-metrics', ({ url }) => {
    const symbol = (url.searchParams.get('symbol') ?? '').trim().toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9./-]{0,19}$/.test(symbol)) throw new HttpError(400, 'A valid ticker is required');
    // Resolved from the CACHED regime, like the entry gate, and part of the cache key so a
    // base-threshold answer is never reused once a regime has raised the bar.
    const policy = getPolicy(), cachedRegime = getCachedRegime()?.regime;
    const compositeMin = resolveCompositeMin(policy, cachedRegime), rsiEntryMin = resolveRsiEntryMin(policy, cachedRegime);
    const cacheKey = `${symbol}|${compositeMin}|${rsiEntryMin}`;
    const cached = tickerMetricsCache.get(cacheKey);
    // The decision steps are rebuilt on every request: the trader's newest decision must not wait out the cache.
    const withPath = (m: Promise<TickerMetrics>) => m.then(metrics => ({ ...metrics, decisionPath: tickerDecisionPath(metrics, policy, cachedRegime ?? null) }));
    if (cached && cached.until > Date.now()) return withPath(cached.result);
    const result = (async () => {
      const errors: string[] = [];
      const [bars, fundamentals, analysts] = await Promise.all([
        collectBars(symbol, 260, '1Day', undefined, 'split').then(o => isPresent(o) ? o.value : (errors.push('Price history is unavailable.'), []))
          .catch(() => (errors.push('Price history could not be loaded.'), [])),
        getFundamentals(symbol).catch(() => (errors.push('Company fundamentals are unavailable.'), null)),
        getAnalystRaw(symbol).then(mapAnalystView).catch((): AnalystView | null => (errors.push('Analyst coverage is unavailable.'), null)),
      ]);
      const tick = getLastTick(), key = canonicalSymbol(symbol);
      const row = tick ? Object.values(tick.watchlist).find(r => canonicalSymbol(r.symbol) === key) ?? null : null;
      const held = tick ? Object.values(tick.positions).find(p => canonicalSymbol(p.symbol) === key) ?? null : null;
      const quote = row?.price != null ? { price: row.price, stale: row.stale } : held?.price != null ? { price: held.price, stale: held.stale } : null;
      return { ...tickerMetrics({ symbol, bars, policy, row, quote, fundamentals, analysts, compositeMin, rsiEntryMin }), errors };
    })();
    if (tickerMetricsCache.size >= 64) tickerMetricsCache.delete(tickerMetricsCache.keys().next().value!);
    tickerMetricsCache.set(cacheKey, { until: Date.now() + 60_000, result });
    return withPath(result);
  });

  add('GET', '/api/equity-history', () => ({ points: equityHistory }));

  add('GET', '/api/watchlist', () => {
    const tick = getLastTick();
    const policy = getPolicy(), regime = getCachedRegime()?.regime ?? null;
    const opts = { compositeMin: resolveCompositeMin(policy, regime), rsiEntryMin: resolveRsiEntryMin(policy, regime), regime };
    const minimum = scoreBreakdown([], opts), weightOf = signalWeights();
    return {
      lastTickAt: tick?.tickAt ?? null,
      // Today's entry minimum (regime-adjusted, the one the entry gate reads) and the weights the
      // Score is built with, so the page can show how each Score is made and whether it clears the bar.
      minimum: { compositeMin: minimum.compositeMin, rsiEntryMin: minimum.rsiEntryMin, regime: minimum.regime, label: minimum.minimumLabel },
      weights: signalsIn('trend').map(s => ({ name: s.name, weight: weightOf(s.name), learned: /^Learned:/i.test(s.name) })),
      // The composite is the learned weighted one, the number the entry gate reads — not a
      // plain mean of the scores. Same reduction the TUI and the compact scan use.
      watchlist: tick ? Object.values(tick.watchlist).map(row => {
        const b = scoreBreakdown(row.signals ?? [], opts);
        return { ...row, composite: signalTally(row.signals ?? []).composite,
          scoreBreakdown: { signals: b.signals, totalWeight: b.totalWeight }, meetsMinimum: b.meetsMinimum };
      }) : [],
    };
  });

  add('GET', '/api/orders', ({ url }) => {
    const status = url.searchParams.get('status') ?? 'open';
    if (status !== 'open' && status !== 'all') throw new HttpError(400, 'status must be "open" or "all"');
    const list = status === 'open' ? pendingOrders() : listOrders();
    return { orders: [...list].sort((a, b) => b.createdAt - a.createdAt) };
  });

  const decide = (decision: 'approve' | 'reject'): Handler => async ({ params, body }) => {
    const reason = decision === 'reject' ? optionalString((await body()).reason, 'reason') : undefined;
    try {
      ui.decide(decision, params.id, reason, OPERATOR);
    } catch (err: any) {
      const msg = err?.message ?? String(err);
      // `orders.ts` throws plain Errors; tell "not found" apart from "already decided".
      throw new HttpError(/no such order/.test(msg) ? 404 : 409, msg);
    }
    return { order: listOrders().find((p) => p.id === params.id) };
  };
  add('POST', '/api/orders/:id/approve', decide('approve'));
  add('POST', '/api/orders/:id/reject', decide('reject'));

  add('GET', '/api/activity-history', ({ url }) => {
    const type = url.searchParams.get('type') ?? 'all';
    if (!['all', 'decision', 'fill', 'event'].includes(type)) throw new HttpError(400, 'type must be all, decision, fill or event');
    const offset = parseNonNegativeInt(url.searchParams.get('offset'), 0, 'offset');
    const limit = Math.max(1, Math.min(parseNonNegativeInt(url.searchParams.get('limit'), 50, 'limit'), 100));
    return activityHistory({ type, query: url.searchParams.get('q') ?? '', offset, limit });
  });

  add('GET', '/api/events', () => {
    const snap = ui.snapshot();
    return { pending: snap.events, activity: snap.activity };
  });

  add('GET', '/api/llm-usage', ({ url }) => {
    const raw = url.searchParams.get('days');
    const days = raw == null || raw === '' ? undefined : Number(raw);
    if (days !== undefined && (!Number.isInteger(days) || days <= 0)) throw new HttpError(400, 'days must be a whole number above 0');
    return { ...llmUsage({ days }), budget: modelBudgetStatus() };
  });

  add('GET', '/api/llm-usage/day', ({ url }) => {
    try { return llmUsageForDay(url.searchParams.get('day') ?? ''); }
    catch (err) { throw new HttpError(400, err instanceof Error ? err.message : String(err)); }
  });

  add('GET', '/api/learning', () => signalScorecard());
  add('GET', '/api/learning/code', ({ url }) => {
    const c = candidates().find(x => x.id === url.searchParams.get('id'));
    if (!c) throw new HttpError(404, 'No such signal');
    return { id: c.id, name: c.name, code: c.code };
  });
  add('GET', '/api/learning/runs', ({ url }) => {
    const raw = url.searchParams.get('limit'), limit = raw == null ? 50 : Number(raw);
    if (!Number.isInteger(limit) || limit <= 0) throw new HttpError(400, 'limit must be a whole number above 0');
    return { runs: learningRuns(limit).reverse() };
  });
  // Operator only: puts back the weights and active learned signals of a chosen past run.
  add('POST', '/api/learning/rollback', async ({ body }) => {
    const input = await body();
    if (typeof input.runId !== 'string' || !input.runId) throw new HttpError(400, 'runId is required');
    try { return rollbackLearning(input.runId); }
    catch (err) { throw new HttpError(404, err instanceof Error ? err.message : String(err)); }
  });
  // Starts a run and returns at once; the run takes about ten seconds once history is saved.
  add('POST', '/api/learning/run', async ({ body }) => {
    const input = await body();
    void triggerLearning({ propose: input.propose === true }).catch(() => undefined);
    return { started: true };
  });
  add('POST', '/api/learning/settings', async ({ body }) => {
    const input = await body();
    for (const k of Object.keys(input)) if (!['enabled', 'proposeIdeas'].includes(k) || typeof input[k] !== 'boolean') throw new HttpError(400, 'Only enabled and proposeIdeas (true/false) can be set');
    return saveLearningSettings(input as any);
  });

  add('GET', '/api/scorecard', ({ url }) => {
    const raw = url.searchParams.get('days');
    if (raw == null) return scorecard();
    const days = Number(raw);
    if (!Number.isInteger(days) || days <= 0) throw new HttpError(400, 'days must be a whole number above 0');
    return scorecard({ days });
  });

  add('GET', '/api/lesson-outcomes', ({ url }) => {
    const raw = url.searchParams.get('days');
    if (raw == null) return lessonOutcomes();
    const days = Number(raw);
    if (!Number.isInteger(days) || days <= 0) throw new HttpError(400, 'days must be a whole number above 0');
    return lessonOutcomes({ days });
  });

  add('GET', '/api/plan-outcomes', ({ url }) => {
    const num = (k: string, min: number, max: number) => {
      const raw = url.searchParams.get(k);
      if (raw == null) return undefined;
      const n = Number(raw);
      if (!Number.isFinite(n) || n < min || n > max) throw new HttpError(400, `${k} must be a number from ${min} to ${max}`);
      return n;
    };
    return planOutcomes({ days: num('days', 1, 3650), horizon: num('horizon', 1, 60), roundTripCostBps: num('roundTripCostBps', 0, 1000),
      limit: num('limit', 1, 500), symbol: url.searchParams.get('symbol') || undefined });
  });

  // Each call hits the broker's portfolio history and one bar fetch per symbol, so a
  // dashboard flipping between windows reuses the answer for a minute.
  const benchmarkChartCache = new Map<string, { until: number; result: Promise<unknown> }>();
  add('GET', '/api/benchmark-chart', ({ url }) => {
    const days = Number(url.searchParams.get('days') ?? 90);
    if (!Number.isInteger(days) || days <= 0 || days > 3650) throw new HttpError(400, 'days must be a whole number from 1 to 3650');
    const symbols = (url.searchParams.get('symbols') ?? 'SPY').split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
    if (symbols.length === 0 || symbols.length > 5 || !symbols.every(s => /^[A-Z0-9][A-Z0-9./-]{0,19}$/.test(s))) {
      throw new HttpError(400, 'symbols must be 1 to 5 valid tickers, comma separated');
    }
    const key = `${days}:${symbols.join(',')}`, cached = benchmarkChartCache.get(key);
    if (cached && cached.until > Date.now()) return cached.result;
    const result = benchmarkChart({ days, symbols });
    result.catch(() => benchmarkChartCache.delete(key));
    if (benchmarkChartCache.size >= 32) benchmarkChartCache.delete(benchmarkChartCache.keys().next().value!);
    benchmarkChartCache.set(key, { until: Date.now() + 60_000, result });
    return result;
  });

  add('GET', '/api/feed', ({ url }) => {
    // `tail=N` returns the newest N entries, so a chat opens on the latest messages.
    if (url.searchParams.has('tail')) {
      const tail = Math.min(parseNonNegativeInt(url.searchParams.get('tail'), DEFAULT_FEED_LIMIT, 'tail'), MAX_FEED_LIMIT);
      return { entries: listRecords<FeedEntry>('activity', { desc: true, limit: tail }).reverse().map(r => ({ ...r.value, seq: r.seq })) };
    }
    const after = parseNonNegativeInt(url.searchParams.get('after'), 0, 'after');
    const limit = Math.min(parseNonNegativeInt(url.searchParams.get('limit'), DEFAULT_FEED_LIMIT, 'limit'), MAX_FEED_LIMIT);
    return { entries: ui.feedAfter(after, limit) };
  });

  // Matched here so it has a 404-free route; the actual handling is in `handle`.
  add('GET', '/api/stream', () => undefined);

  add('GET', '/api/commands', () => ({
    commands: ui.listCommands().filter((c) => c.api)
      .map((c) => ({ name: c.name, aliases: c.aliases ?? [], args: c.args ?? null, help: c.help })),
  }));

  add('POST', '/api/commands/:name', async ({ params, body }) => {
    const name = params.name.toLowerCase();
    const command = ui.listCommands().find((c) => c.api && (c.name === name || c.aliases?.includes(name)));
    if (!command) throw new HttpError(404, `Unknown or unavailable command /${params.name}. Type /help for the list.`);
    const args = optionalString((await body()).args, 'args') ?? '';
    if (args.length > 4000) throw new HttpError(400, 'Command arguments must be at most 4000 characters');
    recordOperatorCommand(OPERATOR, command.name, { args });
    ui.echoOperator(`/${command.name}${args ? ' ' + args : ''}`);
    return ui.runCommand(command.name, args);
  });

  add('GET', '/api/agent-commands', () => ({ commands: listRequests() }));
  add('GET', '/api/lessons', () => ({ lessons: listLessons() }));
  add('POST', '/api/lessons/:id', async ({ body, params }) => {
    const input = await body();
    try { return reviewLesson(params.id, String(input.text ?? ''), input.active as boolean); }
    catch (err: any) { throw new HttpError(400, err.message); }
  });
  add('POST', '/api/messages', async ({ body }) => {
    const text = optionalString((await body()).text, 'text');
    if (!text?.trim()) throw new HttpError(400, 'text is required');
    if (text.length > 4000) throw new HttpError(400, 'Messages must be at most 4000 characters');
    if (/^\s*(\/|approve\b|reject\b)/i.test(text)) throw new HttpError(400, 'Use the explicit account controls for commands and approvals');
    const command = messageService ? messageService(text, OPERATOR) : enqueueRequest('assistant', text, OPERATOR);
    ui.echoOperator(text);
    return { accepted: true, requestId: command.id, status: command.status };
  });

  add('GET', '/api/settings/ai', () => modelBudgetStatus());
  add('POST', '/api/settings/ai', async ({ body }) => {
    const input = await body();
    const has = (key: string) => Object.hasOwn(input, key);
    const bad = (key: string) => has(key) && input[key] !== null && typeof input[key] !== 'number';
    if (!has('maxRequestsPerDay') && !has('maxInputTokensPerDay')) throw new HttpError(400, 'Send maxRequestsPerDay and/or maxInputTokensPerDay');
    if (bad('maxRequestsPerDay')) throw new HttpError(400, 'Daily AI call limit must be a number or null for unlimited');
    if (bad('maxInputTokensPerDay')) throw new HttpError(400, 'Daily AI input-token limit must be a number or null for unlimited');
    try {
      saveAiSettings({ ...(has('maxRequestsPerDay') ? { maxRequestsPerDay: input.maxRequestsPerDay as number | null } : { maxRequestsPerDay: aiSettings().maxRequestsPerDay }),
        ...(has('maxInputTokensPerDay') ? { maxInputTokensPerDay: input.maxInputTokensPerDay as number | null } : {}) });
    }
    catch (err: any) { throw new HttpError(400, err.message); }
    return modelBudgetStatus();
  });
  add('GET', '/api/settings/retention', () => retentionSettings());
  add('POST', '/api/settings/retention', async ({ body }) => {
    const input = await body(), change: Partial<RetentionSettings> = {};
    for (const field of ['snapshotDays', 'receiptDays'] as const) {
      if (!Object.hasOwn(input, field)) continue;
      if (typeof input[field] !== 'number') throw new HttpError(400, `${field} must be a number`);
      change[field] = input[field] as number;
    }
    try { return saveRetentionSettings(change); }
    catch (err: any) { throw new HttpError(400, err.message); }
  });
  add('GET', '/api/settings/ai-connection', () => aiConnectionStatus());
  // `null` clears a saved value so `.env` applies again; a missing field is left as it is.
  add('POST', '/api/settings/ai-connection', async ({ body }) => {
    const input = await body(), change: { model?: string | null; apiKey?: string | null; reasoningEffort?: string | null } = {};
    for (const field of ['model', 'apiKey', 'reasoningEffort'] as const) {
      if (!Object.hasOwn(input, field)) continue;
      if (input[field] !== null && typeof input[field] !== 'string') throw new HttpError(400, `${field} must be text or null`);
      change[field] = input[field] as string | null;
    }
    try { saveAiConnection(change); }
    catch (err: any) { throw new HttpError(400, err.message); }
    return aiConnectionStatus();
  });

  add('GET', '/api/strategy', () => getPolicySnapshot());
  add('POST', '/api/strategy', async ({ body }) => {
    const input = await body();
    const before = getPolicySnapshot();
    let saved: ReturnType<typeof saveStrategy>;
    try { saved = saveStrategy(input.policy, String(input.expectedHash ?? ''), input.playbook as string | undefined); }
    catch (err: any) { throw new HttpError(/changed/.test(err.message) ? 409 : 400, err.message); }
    recordDashboardSave(before, saved);
    return saved;
  });
  // Settings change history, newest first: when, which version, what changed, why and who saved it.
  add('GET', '/api/policy-changes', ({ url }) => {
    const limit = Math.max(1, Math.min(200, parseNonNegativeInt(url.searchParams.get('limit'), 50, 'limit') || 50));
    return { changes: readPolicyChanges(limit).reverse() };
  });
  // Read-only, for debugging: the exact system prompt each agent is given right now.
  // Required lazily — the agent modules import the tool registry, which imports this server's neighbours.
  add('GET', '/api/settings/prompts', () => {
    const prompt = (build: () => string) => { try { return { text: build() }; } catch (err: any) { return { error: err.message }; } };
    return {
      trader: prompt(() => require('../agents/trader').traderSystemPrompt()),
      researcher: prompt(() => require('../agents/researcher').researcherSystemPrompt()),
      assistant: prompt(() => require('../agents/assistant').assistantSystemPrompt()),
    };
  });
  add('GET', '/api/broker-orders', () => {
    const tick = getLastTick();
    return { available: !!tick && !tick.ordersStale, lastTickAt: tick?.tickAt, broker: config.broker, venue: config.venue, orders: tick && !tick.ordersStale ? tick.orders : null };
  });
  add('POST', '/api/positions/:symbol/adopt', async ({ params, body }) => {
    const input = await body(), target = input.target == null ? undefined : Number(input.target);
    try { await adoptHolding(params.symbol, Number(input.stop), target, OPERATOR); }
    catch (err: any) { if (err instanceof AdoptRefused) throw new HttpError(err.kind === 'invalid' ? 400 : 409, err.message); throw err; }
    return { managed: true, protection: 'Waiting for broker confirmation' };
  });
  add('POST', '/api/positions/:symbol/confirm-protection', async ({ params, body }) => {
    const input = await body();
    try { await confirmProtection(params.symbol, String(input.stopOrderId ?? ''), input.targetOrderId as string | undefined, OPERATOR); }
    catch (err: any) { throw new HttpError(409, err.message); }
    return { ok: true, note: 'Protection verified. Trading remains paused until resumed.' };
  });
  add('POST', '/api/positions/:symbol/rearm', async ({ params }) => {
    try { await clearUnplacedProtection(params.symbol, OPERATOR); }
    catch (err: any) { throw new HttpError(400, err.message); }
    return { ok: true };
  });

  return routes;
}

// ── Server-Sent Events ───────────────────────────────────────────────────────

function openStream(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  url: URL,
  ui: HeadlessUI,
  streams: Set<http.ServerResponse>,
): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    Connection: 'keep-alive',
    // Stops nginx from buffering the stream into silence.
    'X-Accel-Buffering': 'no',
  });
  // Node holds the headers until the first write; send one now so the browser knows it is connected.
  res.write(': connected\n\n');

  // A full socket buffer is normal during a replay, not a dead client: Node queues the rest.
  // Only a client that has stopped reading entirely is dropped. Writing after the stream ended
  // throws ERR_STREAM_WRITE_AFTER_END, which took the engine down, so every write checks first.
  const write = (chunk: string): void => {
    if (res.writableEnded || res.destroyed) return;
    res.write(chunk);
    if (res.writableLength > MAX_STREAM_BACKLOG_BYTES) res.end();
  };
  const send = (e: FeedEntry): void => write(`id: ${e.seq}\nevent: feed\ndata: ${JSON.stringify(e)}\n\n`);

  // A browser's EventSource resends the last id it saw on reconnect; replay what it missed.
  const resumeFrom = Number(req.headers['last-event-id'] ?? url.searchParams.get('after') ?? NaN);
  if (Number.isInteger(resumeFrom) && resumeFrom >= 0) {
    const replay = ui.feedAfter(resumeFrom, MAX_FEED_LIMIT + 1);
    if (replay.length > MAX_FEED_LIMIT) { write('event: reset\ndata: {"reason":"Fetch /api/feed to catch up"}\n\n'); res.end(); return; }
    for (const e of replay) send(e);
    if (res.writableEnded) return;
  }

  const unsubscribeFeed = ui.subscribe(send);
  // Tells the dashboard to refetch status/positions — sending the whole tick would be wasteful.
  const unsubscribeTicks = ui.subscribeTicks(() => {
    write(`event: tick\ndata: ${JSON.stringify({ at: new Date().toISOString() })}\n\n`);
  });
  const heartbeat = setInterval(() => {
    write(': keep-alive\n\n');
  }, SSE_HEARTBEAT_MS);
  heartbeat.unref();
  streams.add(res);

  res.on('close', () => {
    clearInterval(heartbeat);
    unsubscribeFeed();
    unsubscribeTicks();
    streams.delete(res);
  });
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function matchRoute(routes: Route[], method: string, path: string): { route: Route; params: Record<string, string> } | null {
  for (const route of routes) {
    if (route.method !== method) continue;
    const m = route.pattern.exec(path);
    if (!m) continue;
    const params: Record<string, string> = {};
    route.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
    return { route, params };
  }
  return null;
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body ?? null);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(text);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, `body larger than ${MAX_BODY_BYTES} bytes`);
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'body is not valid JSON');
  }
  if (parsed == null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function optionalString(v: unknown, name: string): string | undefined {
  if (v == null) return undefined;
  if (typeof v !== 'string') throw new HttpError(400, `${name} must be a string`);
  return v;
}

function parseNonNegativeInt(raw: string | null, fallback: number, name: string): number {
  if (raw == null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new HttpError(400, `${name} must be a whole number, 0 or more`);
  return n;
}
