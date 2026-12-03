import { signalScorecard } from '../learning/loop';
import { readAccount, readPositions, readOrders } from '../core/accountRead';
import { DECISION_TOOL_DEFINITIONS, DECISION_TOOL_NAMES, executeDecisionTool, THESIS_SCHEMA } from './decisionTools';
import { evidenceResult, validateEvidenceIds } from '../journal/evidence';
import { validateThesis, evaluatePremises, type EntryThesis } from '../journal/thesis';
import { LARGE_PAGE_CHAR_BUDGET, LARGE_PAGE_MAX_ROWS, recordPage } from './paging';
import { validateAnnotation } from '../strategy/annotation';
export { actAnnotation } from '../strategy/annotation';
import { ToolRegistry } from '../agents/toolRegistry';
import { agentContext } from '../core/agentContext';
import { requestFeed, getRequest, operatorOrigin, isOperatorRequest } from '../core/requests';
import { broker } from '../broker';
import {
  GuardRejection,
  enterPosition,
  exitPosition,
} from '../strategy/orderManager';
// Only the reporting predicate remains here. The rules that *refuse* an order moved below
// the decision maker, into `enterPosition`, where a second caller cannot skip them.
import { dailyLossStatus } from '../strategy/riskManager';
import { etNow, marketCountdown } from '../core/time';
import { todaySessionTimes } from '../collect/marketCalendar';
import { ackEvent, getPendingEvents, type AckDisposition } from '../features/eventBus';
import { automationLevel } from '../core/automation';
import { createOrder, pendingOrders, listOrders } from '../core/orders';
import { config } from '../core/config';

import { RESEARCH_TOOL_DEFINITIONS, executeResearchTool } from './researchTools';
import { startResearch } from '../agents/researcher';
import {
  ALPACA_DATA_TOOL_DEFINITIONS,
  ALPACA_DATA_TOOL_NAMES,
  executeAlpacaDataTool,
} from './alpacaDataTools';
import { getRegime } from '../macro/regime';
import { correlationGate } from '../strategy/portfolioRisk';
import { exposure } from '../strategy/exposure';
import { getFundamentals } from '../collect/fundamentals';
import { collectBars, DEFAULT_COLLECT_REQUEST } from '../collect';
import { isPresent } from '../collect/types';
import { atr } from '../strategy/indicators';
import { computeSignals, signalSummary, signalTally } from '../strategy/signals';
import { computeMeanReversionSignals } from '../strategy/meanReversion';
import { reversalFilter } from '../strategy/reversal';
import { getLastTick } from '../features/lastTick';
import { entryPlan, riskAwareWatchlistScan } from '../strategy/entryPlanning';
import {
  getPositionSnapshot,
  getState,
} from '../state/state';
import { canonicalSymbol, sameSymbol } from '../core/symbols';
import { decision, readDecisions, readDecisionsNewestFirst, recordDecision } from '../journal/journal';
import type { DecisionRecord } from '../journal/types';
import { decisionItem, latestDecisionPerSymbol } from '../journal/decisionLookup';
import { INLINE_RESULT_LIMIT } from '../agents/savedResults';
import { decisionHistory, decisionMark, sleepRefusedBefore, standingDecision, unresolvedDecisions } from '../journal/reviewDecisions';
import { recordLesson, listLessons, allLessons } from '../journal/lessons';
import { scorecard } from '../review/metrics';
import { benchmark, symbolStats } from '../review/benchmark';
import { readFills } from '../review/fills';
import { pnlReport } from '../review/pnl';
import type { DecisionInput } from '../journal/types';
import { getPolicy, getPolicyHash } from '../policy/load';
import { logger } from '../core/logger';
import type { ToolDefinition } from '../core/types';
import type { OpenOrder, Position } from '../broker/IBroker';

/**
 * Every exit names why it is selling. On 2026-10-06 a scheduled review sold ABBV and PLTR
 * with the reason "no exit thesis change; retaining the managed position" — a hold sentence
 * on a sell, credited to an operator who had asked for nothing. The basis makes the decision
 * explicit, and the two checks below refuse the exact shapes that incident took.
 */
const EXIT_BASES = ['stop_hit', 'target_hit', 'thesis_broken', 'risk_reduction', 'operator_request'] as const;
type ExitBasis = typeof EXIT_BASES[number];

/** Phrases that say the position is being kept. Narrow on purpose: a refusal costs one rewrite. */
const HOLD_LANGUAGE = /\bretain(s|ed|ing)?\b|\bno exit\b|\b(keep|keeping|continue|continuing|remain|remaining) (to )?hold(ing)?\b|\bthesis (is |remains |still )?intact\b/i;

// ── Tool definitions ──────────────────────────────────────────────────────────

export const TRADER_TOOL_DEFINITIONS: ToolDefinition[] = [
  ...DECISION_TOOL_DEFINITIONS,
  {
    name: 'get_entry_plan',
    description: 'Size a proposed long equity trade against the user risk profile sizing at the IOC entry limit, with reward:risk measured from the current quote, current holdings, sector limits and estimated portfolio volatility. Returns maxQty and measured risk. Choose a supported stop and target first; never move them merely to pass a budget. This is a read-only plan, not an order or an approval.',
    input_schema: { type: 'object', properties: {
      symbol: { type: 'string' }, price: { type: 'number', minimum: 0.01 },
      stopLoss: { type: 'number', minimum: 0.01 }, takeProfit: { type: 'number', minimum: 0.01 },
    }, required: ['symbol', 'price', 'stopLoss', 'takeProfit'] },
  },
  { name: 'get_lessons', description: 'Read your saved lessons (your memory across cycles). Filter by symbol to see what you learned about one stock before trading it, or by category. Returns up to 100 lessons, newest first, plus `total`; if `nextOffset` is set there are more, so call again with offset = nextOffset.', input_schema: { type: 'object', properties: {
    symbol: { type: 'string', description: 'Only lessons about this stock.' },
    category: { type: 'string', enum: ['stock', 'behaviour', 'mistake'] },
    includeRetired: { type: 'boolean', description: 'Also show retired or replaced lessons. Default false.' },
    offset: { type: 'integer', minimum: 0, description: 'Skip this many of the newest lessons (paging). Default 0.' },
  }, required: [] } },
  { name: 'get_requests', description: 'Read requests in short form: ID, role, initiating actor, status, a short title, and linked order IDs. Without arguments: open requests plus the few that changed last. Pass the returned cursor as since to get only requests that changed after it (an empty list with unchangedSince means nothing is new). Pass id for one request in full, with its text and result. Only read this again when a new request event arrived; it does not change otherwise. Read get_orders for broker outcomes.', input_schema: { type: 'object', properties: {
    since: { type: 'string', description: 'The cursor from an earlier get_requests call. Only requests that changed after it are returned.' },
    id: { type: 'string', description: 'One request ID: returns that request in full.' },
    limit: { type: 'integer', minimum: 1, maximum: 50, description: 'How many requests at most. Default 10 (open requests are always included without since).' },
  }, required: [] } },
  {
    name: 'get_market_status',
    description: 'Get current market status: session (regular, extended or closed), ET time, and minutes until the next regular open or close. Entries and exits can trade in the extended session as well as regular hours.',
    input_schema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'get_account',
    description: 'Get account state: equity, cash, buying power, daily P&L vs start-of-day, and whether the daily loss limit is breached.',
    input_schema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'get_positions',
    description: 'Get all currently open positions with symbol, qty, avg cost, market value, and unrealized P&L.',
    input_schema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'get_open_orders',
    description: "Read broker orders grouped by position. Match ownership by recorded order ID. Desired stop levels and actual broker stops are separate facts; inspect both price and quantity before claiming full protection.",
    input_schema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'execute_entry',
    description: "Queue a whole-share long equity entry under the active strategy. ok:true is a queue receipt. An automatic or human-approved order is executed separately using an IOC limit buy; fills and broker protection are reconciled later. Inspect get_orders before reporting any fill or stop as confirmed.",
    input_schema: {
      type: 'object',
      properties: {
        symbol: { type: 'string' },
        qty: { type: 'number', description: 'Number of shares to buy.' },
        price: { type: 'number', description: 'Current/expected entry price.' },
        stopLoss: { type: 'number', description: 'Absolute stop-loss price. A real sell stop is placed at the venue at this level, so choose it as a price you are content to be sold at unattended, not as a rough marker.' },
        takeProfit: { type: 'number', description: 'Absolute take-profit price.' },
        atr: { type: 'number', description: 'ATR at entry. Recorded as the baseline the stop was sized against.' },
        reason: { type: 'string', description: 'Why you are buying now: the setup and the measured numbers behind it (signals, levels), in one or two sentences.' },
        thesis: THESIS_SCHEMA,
        invalidation: { type: 'string', description: 'What would make you exit besides the stop and target: the condition that would mean the reason above is no longer true. Later exits are judged against this.' },
        eventId: { type: 'string', description: 'Optional — the MACHINE EVENTS id this entry answers, verbatim. Links the decision to what prompted it.' },
      },
      required: ['symbol', 'qty', 'price', 'stopLoss', 'takeProfit', 'atr', 'reason', 'invalidation', 'thesis'],
    },
  },
  {
    name: 'annotate_position',
    description: "Queue a stop/target adjustment for an already managed holding. Human adoption is required for unmanaged holdings. Stops can only tighten upward; targets can only move closer, or be removed with removeTarget when the operator asks. The original entry thesis is preserved; this management rationale and broker confirmation are recorded separately.",
    input_schema: {
      type: 'object',
      properties: {
        symbol:       { type: 'string', description: 'Ticker exactly as it appears in the portfolio.' },
        stopLoss:     { type: 'number', description: 'Absolute stop-loss price. Must be below the CURRENT price — an inherited position may be underwater, in which case a sane stop sits above its original entry.' },
        takeProfit:   { type: 'number', description: 'Absolute take-profit price. Must be above the current price.' },
        removeTarget: { type: 'boolean', description: 'Cancel the take-profit order and keep only the stop. Only when the operator asked for it. stopLoss may be omitted to keep the recorded stop.' },
        thesis:       { type: 'string', description: 'One-sentence holding thesis: why you are still in, and what would invalidate it.' },
      },
      required: ['symbol', 'thesis'],
    },
  },
  {
    name: 'execute_exit',
    description: "Queue an exit from a managed position. Omit qty to request the whole holding, or provide whole shares to sell part. Use record_position_review for a material holding assessment and ack_event for event handling. Existing protection stays until the executor attempts the exit. Inspect action status for approval, submission and fills.",
    input_schema: {
      type: 'object',
      properties: {
        symbol: { type: 'string' },
        evidenceIds: { type: 'array', maxItems: 10, items: { type: 'string' }, description: 'Observation IDs supporting this exit. Required for thesis_broken and risk_reduction.' },
        basis: {
          type: 'string',
          enum: [...EXIT_BASES],
          description: 'Why you are selling now. stop_hit / target_hit = the price reached the recorded level; thesis_broken = what the entry relied on is no longer true; risk_reduction = cutting exposure for a portfolio or risk reason; operator_request = the operator explicitly asked for this exit. A scheduled review is not an operator request.',
        },
        reason: { type: 'string', description: 'One or two sentences: what changed since the last hold, with the numbers that show it. Must describe a sell, not a hold.' },
        qty: { type: 'number', description: 'Optional — shares to sell. Must be a whole number no greater than the position held. Omit to close the whole position.' },
        eventId: { type: 'string', description: 'Optional — the MACHINE EVENTS id this exit answers, verbatim. Links the decision to what prompted it.' },
      },
      required: ['symbol', 'basis', 'reason'],
    },
  },
  {
    name: 'get_pending_events',
    description: 'Read the full evidence for every machine event that has fired and not been acked. The MACHINE EVENTS block in the cycle context is a summary of these; call this for the numbers behind a headline. All-clears (condition_resolved) come grouped as allClears — just their ids, by what cleared — so ack them by id; pass kind: "condition_resolved" for their full evidence.',
    input_schema: {
      type: 'object',
      properties: {
        kind: { type: 'string', description: 'Optional — only events of this kind, all in full (e.g. "condition_resolved").' },
      },
      required: [],
    },
  },
  {
    name: 'get_orders',
    description: "Read automatic and manual orders and their authoritative parameters, statuses, and broker results. Only pending orders await a human decision. approved waits for execution; submitted/partial await fills; unknown needs broker review. No model can approve or reject an action.",
    input_schema: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'Optional — filter to one symbol.' },
        includeDecided: { type: 'boolean', description: 'Include already-decided orders (approved/rejected/expired/executed/failed), not just ones still open. Default false — only pending and approved-not-yet-executed.' },
      },
      required: [],
    },
  },
  {
    name: 'ack_event',
    description: "Record how an incident is being handled. acting requires an existing orderId linked to this event; the incident remains open until that order succeeds. Acknowledging a critical or urgent incident records observation without resolving it. ignoring requires a reason and explicitly declines action.",
    input_schema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The event id, verbatim from MACHINE EVENTS or get_pending_events.' },
        orderId: { type: 'string', description: 'Required for acting: an existing order linked to this event.' },
        disposition: {
          type: 'string',
          enum: ['acting', 'acknowledged', 'ignoring'],
          description: 'acting = you are placing an order about it now; acknowledged = seen, no action needed; ignoring = deliberately declining to act.',
        },
        note: { type: 'string', description: 'One sentence: why this disposition. Required when disposition is "ignoring". For "acknowledged": supply a note only when you have reasoning worth preserving across cycles — e.g. why you are holding despite a warning. Omit for routine feed events on symbols you do not hold; those produce no journal entry.' },
      },
      required: ['id', 'disposition'],
    },
  },
  {
    name: 'get_journal',
    description: 'Read past decisions, oldest first: entries, exits, holds, skips, adjustments, guard vetoes and venue rejections, each with its rationale and the numbers it intended. This is the durable record of what this system has done and why, back to its first decision. Filter by symbol, kind and date. To walk the whole history, page backwards: pass the returned `nextBefore` as `before` until `more` is false. Most records are skips; pass kinds to leave them out. Kinds: skip = a candidate passed on (a declined or deferred buy), hold = a holding kept, entry = a buy, exit = a sale. For the trader\'s own reasons one by one: brief:true gives each decision as {at, symbol, kind, decision, actor, reason (whole), basis (the numbers it was based on when recorded: price, composite, riskAdjustedScore, stop, target, plan with allowed/maxQty/rewardRisk/refusals), id}, and newestFirst:true lists newest first; e.g. the last 10 skips = kinds ["skip"], limit 10, brief, newestFirst, in one small result. latestPerSymbol:true with symbols gives each named stock\'s latest decision (kinds still apply) and whether it still stands (stillStands) or what changed since (changedSince), or decision null when none was ever recorded.',
    input_schema: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'Optional — filter to one symbol.' },
        kinds: { type: 'array', items: { type: 'string', enum: ['entry', 'exit', 'hold', 'skip', 'adjustment', 'veto', 'rejected'] }, description: 'Optional — only these kinds, e.g. ["entry","exit"] for trades only.' },
        since: { type: 'string', description: 'Optional ISO date or time — only decisions at or after it.' },
        until: { type: 'string', description: 'Optional ISO date or time — only decisions before it.' },
        before: { type: 'string', description: 'Optional — a decision id from a previous page\'s `nextBefore`: return the page of matches just older than it.' },
        limit: { type: 'integer', description: 'Most recent N matching records (default 20).', minimum: 1, maximum: 200 },
        symbols: { type: 'array', items: { type: 'string' }, maxItems: 50, description: 'Optional — filter to these symbols (with or instead of symbol).' },
        brief: { type: 'boolean', description: 'Optional — each decision as when, symbol, kind, decision, the whole reason and its recorded numbers (basis).' },
        newestFirst: { type: 'boolean', description: 'Optional — list the page newest first instead of oldest first.' },
        latestPerSymbol: { type: 'boolean', description: 'Optional — with symbols: one entry per symbol, its latest decision with stillStands / changedSince, or decision null if none recorded.' },
      },
      required: [],
    },
  },
  {
    name: 'get_pnl',
    description: 'Profit in dollars, all in one answer: realized (from every sell, matched on average cost, so partial sells count as soon as they fill), unrealized (the broker\'s figure on what is still held) and their total, overall and per stock. Covers all history unless days is given. Use it for "how much have we made"; get_scorecard is for the quality of finished trades (win rate, expectancy) and get_benchmark for the return against SPY. Never state a profit figure you did not read from here. Read `caveats` first.',
    input_schema: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'Optional — one stock only.' },
        days: { type: 'integer', description: 'Optional — realized profit from sells in the last N days only. Unrealized is always as of now.', minimum: 1, maximum: 3650 },
      },
      required: [],
    },
  },
  {
    name: 'get_scorecard',
    description: 'Measured performance over COMPLETED round trips, computed from venue fills joined to the journal — win rate, expectancy in dollars, percent and R multiples, hold times split by winners and losers, drawdown, stop discipline, and breakdowns by symbol and policy version. Every number is arithmetic, not an estimate; never state your win rate, expectancy or stop-respect rate without calling this. Read `caveats` first — it states what the sample cannot support. Open positions are excluded, because half a trade has no outcome.',
    input_schema: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'Optional — one symbol only.' },
        days: { type: 'integer', description: 'Optional lookback on EXIT date. Omit for all history.', minimum: 1, maximum: 3650 },
      },
      required: [],
    },
  },
  {
    name: 'get_benchmark',
    description: 'The scoreboard: what the ACCOUNT returned over a window against what SPY returned over the same sessions, plus the Sharpe ratio and max drawdown of each. This is the only tool that answers "was trading this worth doing instead of holding the index" — get_scorecard measures the SHAPE of the trades (win rate, expectancy, stop discipline) and can look excellent while this shows the index beat you, so a claim about performance needs both. Reads the equity curve, so it covers open positions too, and it works before any round trip has closed. Read `caveats` first: a short window, or a deposit sitting inside it, makes the excess figure unattributable. Never state a return, an excess or a Sharpe you did not read from here.',
    input_schema: {
      type: 'object',
      properties: {
        days: { type: 'integer', description: 'Calendar lookback (default 30). `window.sessions` reports how many sessions the two series actually shared.', minimum: 2, maximum: 3650 },
      },
      required: [],
    },
  },
  {
    name: 'get_price_stats',
    description: 'Sharpe ratio, annualized volatility, max drawdown and total return for ONE symbol\'s own price series — not compared to your account or to SPY (that is get_benchmark). Same methodology as get_benchmark: simple daily returns, zero risk-free rate, annualized by sqrt(252) trading sessions. Use this for "what is <TICKER>\'s Sharpe/volatility/drawdown" for any symbol, including ones you do not hold. Read `caveats` first — windows under 5 sessions return null instead of a number, and short windows make every figure noisy. Never compute a Sharpe by hand from bars; this is the only validated source for one.',
    input_schema: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'Ticker symbol.' },
        days: { type: 'integer', description: 'Calendar lookback (default 30).', minimum: 2, maximum: 3650 },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'write_lesson',
    description: "Save something you learned so future cycles remember it — your context is rebuilt from scratch each cycle and anything not saved here is forgotten. Three kinds: 'stock' = how a particular stock behaves (needs symbol); 'behaviour' = a habit of yours worth keeping or changing; 'mistake' = an error you made (a refused order, a missed check, a late exit, a wrong assumption) and what to do instead. Write it as a concrete rule for next time with the facts behind it, not a cycle summary. If an existing lesson is wrong or can be improved, pass its id in supersedes to replace it. Lessons are advice; they never override strategy, settings or approvals.",
    input_schema: {
      type: 'object',
      properties: {
        category: { type: 'string', enum: ['stock', 'behaviour', 'mistake'], description: 'What the lesson is about.' },
        symbol: { type: 'string', description: 'The stock it is about. Required for category stock; optional otherwise.' },
        lesson: {
          type: 'string',
          description: 'What happened, what it tells you, and what you will do differently next time. Include the numbers that matter.',
        },
        evidenceIds: { type: 'array', items: { type: 'string' }, maxItems: 10, description: 'Optional: journal decision IDs behind it (e.g. the entry and exit of a closed trade). Must be real IDs.' },
        supersedes: { type: 'string', description: 'Optional: id of an earlier lesson this one replaces. The old one is retired.' },
      },
      required: ['category', 'lesson'],
    },
  },
  {
    name: 'get_macro_regime',
    description: 'Classify the current macro regime (expansion, late_cycle, recession, recovery) based on GDP growth, unemployment, CPI, yield curve, and VIX from FRED. Cached for 6h. Use this to condition entry aggressiveness: tighten in late_cycle/recession, widen in expansion/recovery.',
    input_schema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'get_signals',
    description: 'Compute the five entry signals — EMA Momentum, Trend Strength, Volume, Breakout, MACD — for any symbol, each scored -1 (strongly bearish) to +1 (strongly bullish), plus any model-written signals the learning layer has promoted (named "Learned: …"), plus tally.composite (their weighted mean — weights come from the learning layer and are 1 until it has measured evidence; the number to threshold on), the reversal filter, ATR and the last close. All five measure trend and are highly correlated, so their COUNTS inflate: 5/5 bullish is closer to one confirmation counted five times, which is why the composite keeps the magnitude the vote throws away. reversal is separate and NOT in the composite — it is contrarian and monthly, its score is negative when the name has already run, and chasing: true means the move has cleared the chase threshold for its market-cap bucket. This is the SAME deterministic computation that fills the signal evidence on an entry_signal event, run on demand: use it for a candidate that has not fired an event, so a signal breakdown you report is one you actually measured. Never state which signals are bullish or bearish, or quote a composite or a reversal reading, without this tool or get_pending_events.',
    input_schema: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'Ticker symbol to score.' },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'get_signal_scorecard',
    description: 'How well each signal has actually predicted returns, measured by the learning layer on ~60 large US stocks over ten years of daily bars: for every built-in signal and every model-written candidate, the daily rank agreement (IC) between its score and the next five trading days\' return, its t-figure, hit rate, top-minus-bottom spread, and the same split by up and down markets; for older years, the last two years and (for candidates) live days since creation. Each signal also carries `etfOnly`: the same IC and t-figure on the index and sector ETFs alone, which the stock list (today\'s big winners) cannot flatter. Also the current composite weights, each candidate\'s status (testing, shadow, active, rejected, retired) with the reason, and recent changes. Each signal also carries `realTrades`: on the trader\'s own closed round trips (real fills, after reported fees), the average P&L when it was positive vs negative at entry and the rank agreement between its entry score and the return — not evidence below about 20 closed trades. Read `howToRead` first. Use it before leaning on a signal: a composite built from signals with IC near zero is not evidence of an edge. Never claim a signal works or does not without reading this.',
    input_schema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'get_watchlist_scan',
    description: 'Read compact stable pages of the last computed watchlist. One page holds many rows (about 100+ compact rows; a normal watchlist fits in 1-3 pages), so leave limit unset. Follow nextOffset with snapshotId until null. Compact rows hold only what is needed to pick candidates: symbol, composite, meanReversionComposite, riskAdjustedScore, price and staleness, RSI, ATR, chasing, notScored and risk fit (allowed, maxQty, the rules that block it); a name you decided in an earlier cycle carries `decided` {at, decision, id} while that decision still stands (no need to decide it again), or `changedSinceDecision` saying what changed (decide it again); details:true retrieves full signal evidence from the SAME snapshot. All non-held symbols are preserved, including notScored rows; heldExcluded identifies holdings. tickAt and ageMs describe freshness. Signals and riskAdjustedScore are measured heuristics, not independent confirmations or expected returns. Get fresh get_signals and an entry plan with supported levels for a researched candidate.',
    input_schema: {
      type: 'object',
      properties: { snapshotId: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: LARGE_PAGE_MAX_ROWS }, details: { type: 'boolean' } },
      required: [],
    },
  },
  {
    name: 'get_correlation',
    description: 'Check how correlated a candidate entry is with current holdings. Returns the max pairwise correlation and a sizing recommendation. Call this BEFORE execute_entry to assess diversification.',
    input_schema: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'Candidate ticker to check against existing positions.' },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'get_exposure',
    description: 'Measure the shape of the book: per-position weight as a percentage of equity, sector, gross deployed, cash, the largest single-name and sector weights, a Herfindahl concentration index, and every held-vs-held correlation pair. This is the ONLY source of a sector or a weight in this system — a sector weight you did not read from here is a fabricated one. Sectors are null where the venue reports none (normal for ETFs) and the caveats name which.',
    input_schema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'get_calendar',
    description: 'Read the scheduled catalysts for one symbol: the next earnings date and how many days away it is, whether that date is confirmed or still an estimate, the window when Yahoo reports more than one candidate day, the ex-dividend and dividend dates, and the last four quarters of EPS actual vs estimate. This is the ONLY source of an earnings date in this system — a date you did not read here is a fabricated one, and a web search is not a substitute. An ATR stop does not protect across an earnings gap, because a gap is jumped and not hit, so check this before opening and before deciding to hold through a print. Fields are null where Yahoo reports nothing, never zero; ETFs have no earnings at all and the caveats say so. Where the date is an estimate, saying so is the honest answer.',
    input_schema: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'Ticker symbol.' },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'get_fundamentals',
    description: 'Measure how crowded, liquid, leveraged and well-regarded one name is: short interest as a percentage of float and its direction of travel, float, institutional and insider holdings, beta, market cap, average and 10-day volume, the 52-week range, cash, debt, debt-to-equity, current ratio, profit margin, revenue and earnings growth, free cash flow, and how many analysts raised or cut their EPS estimate in the last 30 days. Estimates being cut into a momentum entry is the most useful thing here. Percentages are already scaled — do not re-scale them. Fields are null where Yahoo reports nothing, never zero, and short interest is published roughly biweekly so the caveats name its as-of date and age. Contains no price targets and no analyst recommendations by design: those are another system\'s verdicts, not measurements.',
    input_schema: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'Ticker symbol.' },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'request_research',
    description: 'Start full research on one stock in the separate research worker: business, news and SEC filings, trend, catalysts, portfolio fit and proposed entry/stop/target levels, ending in a saved buy/wait/skip candidate review or a holding review. Use it on a candidate that interests you but that you cannot judge yet; it counts as the decision on that name for this cycle, and a request_finished event wakes you with the verdict. Returns a request ID immediately. It places no orders, runs even while trading is paused, and a stock already being researched is not started twice. Asked from chat, the finished summary is posted to the chat; otherwise read the saved verdict later with get_decision_followup.',
    input_schema: {
      type: 'object',
      properties: { symbol: { type: 'string', description: 'Ticker as written, e.g. "BRK.B".' } },
      required: ['symbol'],
    },
  },
  {
    name: 'sleep',
    description: "End this trader cycle or request turn. Call it separately, after inspecting all earlier order results; remaining calls in the same batch will not execute. There is no timer to set: the heartbeat and urgent events wake you again. It is refused once if a decision is still open this cycle: an entry plan or exit comparison you ran with no review recorded, a buy/reduce/exit review with no order sent, or — while the market is open and the account is below its investment target — one of the best-ranked scan candidates that fits the risk budget with neither an entry nor a recorded review. The refusal lists them.",
    input_schema: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: 'Why the cycle is complete.' },
        answer: { type: 'string', description: "Required when this turn is an OPERATOR REQUEST: your reply to the operator, in plain words. Answer their question, or say what you did about their request — or, if you could not do it, what blocked it (rule, order id, missing tool) and what they can do instead. This is the reply they see in the chat; your other tool calls are not." },
      },
      required: ['reason'],
    },
  },
  // Native Alpaca market data — bars, snapshots, movers, news — direct REST calls.
  // Order-placement tools are excluded: those go through enterPosition/exitPosition.
  ...ALPACA_DATA_TOOL_DEFINITIONS,
  // General web search for anything not covered by Alpaca's market data API.
  ...RESEARCH_TOOL_DEFINITIONS,
];

// ── Executor ──────────────────────────────────────────────────────────────────

async function dispatchTraderTool(
  name: string,
  input: Record<string, unknown>,
): Promise<string> {
  try {
    switch (name) {
      case 'sleep': return toolSleep(input);
      case 'get_lessons': {
        const matching = allLessons(input.includeRetired !== true, { symbol: input.symbol as string | undefined, category: input.category as string | undefined });
        const offset = Math.max(0, Math.floor(Number(input.offset) || 0));
        const rows = matching.slice(offset, offset + 100);
        const nextOffset = offset + rows.length < matching.length ? offset + rows.length : null;
        return JSON.stringify({ count: rows.length, total: matching.length, offset, nextOffset, lessons: rows.map(l => ({ id: l.id, category: l.category ?? 'behaviour', symbol: l.symbol ?? null, text: l.text, at: l.at, active: l.active,
          evidenceIds: l.evidenceIds, ...(l.replacedBy ? { replacedBy: l.replacedBy } : {}) })) });
      }
      case 'get_requests': {
        if (input.id) {
          const request = getRequest(String(input.id));
          return JSON.stringify(request ? { ok: true, request } : { ok: false, error: `No request with id ${input.id}.` });
        }
        return JSON.stringify(requestFeed({ since: input.since ? String(input.since) : undefined, limit: input.limit == null ? undefined : Number(input.limit) }));
      }
      case 'get_market_status':   return await toolGetMarketStatus();
      case 'get_account':         return await toolGetAccount();
      case 'get_positions':       return await toolGetPositions();
      case 'get_open_orders':     return await toolGetOpenOrders();
      case 'get_macro_regime':    return await toolGetMacroRegime();
      case 'get_signals':         return await toolGetSignals(input);
      case 'get_signal_scorecard': return JSON.stringify(signalScorecard());
      case 'get_watchlist_scan': {
        const scan = input.snapshotId ? { rows: [] } : markDecided(await riskAwareWatchlistScan());
        // The page is sized on the rows it actually returns, so compact pages hold many more stocks.
        return JSON.stringify(recordPage(name, scan, 'rows', input, { budget: LARGE_PAGE_CHAR_BUDGET, defaultLimit: LARGE_PAGE_MAX_ROWS,
          maxLimit: LARGE_PAGE_MAX_ROWS, project: input.details ? undefined : compactScanRow }));
      }
      case 'get_entry_plan':     return JSON.stringify(await entryPlan(input as { symbol: string; price: number; stopLoss: number; takeProfit: number }));
      case 'get_correlation':     return await toolGetCorrelation(input);
      case 'get_exposure':        return await toolGetExposure();
      case 'get_calendar':        return await toolGetCalendar(input);
      case 'get_fundamentals':    return await toolGetFundamentals(input);
      case 'execute_entry':       return await toolExecuteEntry(input);
      case 'annotate_position':   return await toolAnnotatePosition(input);
      case 'execute_exit':        return await toolExecuteExit(input);
      case 'get_pending_events':  return toolGetPendingEvents(input);
      case 'get_orders':       return toolGetOrders(input);
      case 'ack_event':           return toolAckEvent(input);
      case 'get_journal':         return toolGetJournal(input);
      case 'get_pnl':             return await toolGetPnl(input);
      case 'get_scorecard':       return toolGetScorecard(input);
      case 'get_benchmark':       return await toolGetBenchmark(input);
      case 'get_price_stats':     return await toolGetPriceStats(input);
      case 'write_lesson':        return toolWriteLesson(input);
      case 'request_research': {
        // Asked from chat, the operator is waiting there for the summary.
        const fromChat = agentContext.getStore()?.role === 'assistant';
        const request = startResearch(String(input.symbol), agentContext.getStore()?.actorId ?? 'system', fromChat ? { replyToChat: true } : {});
        return JSON.stringify({ ok: true, requestId: request.id, status: request.status, symbol: request.symbol,
          note: fromChat ? 'The summary is posted to this chat when the research finishes. Use get_requests for its status.'
            : 'Research runs separately and places no orders. Its verdict is saved as a candidate or holding review.' });
      }
      default:
        if (DECISION_TOOL_NAMES.has(name)) return executeDecisionTool(name, input);
        if (ALPACA_DATA_TOOL_NAMES.has(name)) return await executeAlpacaDataTool(name, input);
        return (await executeResearchTool(name, input))
          ?? JSON.stringify({ error: `Unknown tool: ${name}` });
    }
  } catch (err: any) {
    logger.error(`[TraderTool:${name}] ${err.message}`);
    // Guard refusals are caught and journalled by the entry and exit tools, and no tool here
    // talks to the broker's order endpoints (the order executor does), so this is the rest.
    return JSON.stringify({ error: err.message });
  }
}

/**
 * The trader's scan marks each name it already decided in an earlier request: `decided` while the
 * decision still stands (skip it), `changedSinceDecision` with what changed when it needs a fresh
 * look. Only the decision's id is given; its reason stays whole in the journal / review.
 */
function markDecided<S extends { rows: any[] }>(scan: S): S {
  const context = agentContext.getStore();
  if (context?.role !== 'trader' || !context.requestId || !scan.rows.length) return scan;
  const history = decisionHistory(context.requestId);
  return { ...scan, rows: scan.rows.map(r => {
    if (r.held || !r.symbol) return r;
    const mark = decisionMark(standingDecision(history, { symbol: r.symbol, price: r.price, atr: r.atr, composite: r.tally?.composite ?? null, riskAdjustedScore: r.riskAdjustedScore ?? null }));
    return Object.keys(mark).length ? { ...r, ...mark } : r;
  }) };
}

/**
 * A scan row cut to the fields needed to pick candidates. Fields are dropped whole; no text is shortened.
 * Full evidence (signals, summaries, risk messages) stays behind details:true and get_signals.
 */
export function compactScanRow(r: any) {
  const row: Record<string, unknown> = { symbol: r.symbol, composite: r.tally?.composite ?? null, meanReversionComposite: r.meanReversionTally?.composite ?? null,
    riskAdjustedScore: r.riskAdjustedScore ?? null, price: r.price, priceStale: r.priceStale, rsi: r.rsi, atr: r.atr };
  if (r.priceStale && r.priceStaleReason) row.priceStaleReason = r.priceStaleReason;
  if (r.reversal?.chasing) row.chasing = true;
  if (r.notScored) row.notScored = r.notScored;
  if (r.held) row.held = true;
  if (r.decided) row.decided = r.decided;
  if (r.changedSinceDecision) row.changedSinceDecision = r.changedSinceDecision;
  row.riskFit = r.riskFit ? { allowed: r.riskFit.allowed, maxQty: r.riskFit.maxQty,
    ...(r.riskFit.violations?.length ? { blockedBy: r.riskFit.violations.map((v: any) => v.rule) } : {}) } : null;
  return row;
}

const OBSERVATION_TOOLS = new Set(['get_market_status','get_account','get_positions','get_open_orders','get_macro_regime','get_signals','get_signal_scorecard','get_watchlist_scan','get_entry_plan','get_correlation','get_exposure','get_calendar','get_fundamentals','get_pending_events', ...ALPACA_DATA_TOOL_NAMES, 'web_search']);
export const TRADER_REGISTRY = new ToolRegistry(TRADER_TOOL_DEFINITIONS, async (name, input) => {
  const result = await dispatchTraderTool(name, input);
  return OBSERVATION_TOOLS.has(name) ? evidenceResult(name, result, typeof input.symbol === 'string' ? canonicalSymbol(input.symbol) : undefined) : result;
});
export const executeTraderTool = (name: string, input: Record<string, unknown>) => TRADER_REGISTRY.execute(name, input);

// ── Implementations ───────────────────────────────────────────────────────────

export interface MarketStatusSnapshot {
  /**
   * Where orders can trade now: `regular` and `extended` both trade (extended is
   * 04:00–09:30 / 16:00–20:00 ET, limit orders only); only `closed` refuses orders.
   */
  session: 'regular' | 'extended' | 'closed';
  etTime: string;
  utcTime: string;
  isWeekend: boolean;
  minutesUntilChange: number | null;
  changeLabel: string;
  /** One plain sentence: closed names both the 04:00 extended start and the 09:30 regular open. */
  countdownText: string;
}

/**
 * Shared by the `get_market_status` tool and the cycle-context header, so the two never
 * derive market-open/close timing differently.
 */
export async function getMarketStatusSnapshot(): Promise<MarketStatusSnapshot> {
  const session = await broker.marketSession();
  const now = new Date();
  const { day, timeStr } = etNow(now);
  const isWeekend = day === 0 || day === 6;
  const { minutesUntilChange, changeLabel, countdownText } = marketCountdown(session, now, await todaySessionTimes(now));

  return {
    session,
    etTime: timeStr,
    utcTime: now.toISOString(),
    isWeekend,
    minutesUntilChange,
    changeLabel,
    countdownText,
  };
}

async function toolGetMarketStatus(): Promise<string> {
  return JSON.stringify(await getMarketStatusSnapshot());
}

async function toolGetMacroRegime(): Promise<string> {
  const regime = await getRegime();
  return JSON.stringify(regime);
}

/**
 * The five signal scores for one symbol, plus their composite and the reversal filter.
 *
 *
 * Until this existed, signals could ONLY reach the trader as `evidence.signals` on an
 * `entry_signal` event — which fires on an EMA cross, not on being asked about. A
 * discretionary scan ("enter the best setup on the watchlist") therefore had no way to
 * obtain them, and the rationale it wrote named signals it had never seen, using the
 * five names TRADER.md lists.
 *
 * Same bar request and same `minBars` floor as `collectAndCompute`, so a scan and an
 * event cannot report different scores for the same symbol at the same moment.
 */
async function toolGetSignals(input: Record<string, unknown>): Promise<string> {
  const symbol = String(input.symbol ?? '').toUpperCase();
  const policy = getPolicy();

  const bars = await collectBars(
    symbol,
    DEFAULT_COLLECT_REQUEST.barLimit,
    DEFAULT_COLLECT_REQUEST.timeframe,
  );

  if (!isPresent(bars)) {
    return JSON.stringify({
      symbol,
      error: `no bars from ${bars.source}: ${bars.error}`,
      signals: [],
    });
  }

  // Staleness is refusal, not a caveat: `buildWatchlistData` declines to score a stale
  // series, and a tool that scored one anyway would be a second opinion on what
  // "scoreable" means.
  if (bars.stale) {
    return JSON.stringify({
      symbol,
      error: `bars are stale (asOf ${bars.asOf}) — not scoring`,
      signals: [],
    });
  }

  if (bars.value.length < policy.strategy.minBars) {
    return JSON.stringify({
      symbol,
      error: `insufficient history: ${bars.value.length} bars, need ${policy.strategy.minBars}`,
      signals: [],
    });
  }

  const signals = computeSignals(bars.value, policy);
  const meanReversionSignals = computeMeanReversionSignals(bars.value, policy);
  const atrSeries = atr(bars.value, policy.strategy.atrPeriod);
  const lastBar = bars.value[bars.value.length - 1];

  // Fetched rather than read from the cache, unlike the tick's cache-only path: this is the
  // "read it fresh, and for a symbol the watchlist may not cover" tool, so the one symbol it
  // was asked about is worth a round trip. A failure costs the size adjustment and nothing
  // else — the filter says `sizeBucket: 'unknown'` for itself — so it must not take the tool
  // down, and an unreachable Yahoo is not evidence about the trade.
  let marketCap: number | null = null;
  try {
    marketCap = (await getFundamentals(symbol)).liquidity.marketCap;
  } catch {
    marketCap = null;
  }

  return JSON.stringify({
    symbol,
    asOf: bars.asOf,
    timeframe: DEFAULT_COLLECT_REQUEST.timeframe,
    bars: bars.value.length,
    lastClose: lastBar.c,
    atr: atrSeries.length > 0 ? parseFloat(atrSeries[atrSeries.length - 1].toFixed(2)) : null,
    signals,
    tally: signalTally(signals),
    meanReversion: {
      signals: meanReversionSignals,
      tally: signalTally(meanReversionSignals),
      summary: signalSummary(meanReversionSignals),
    },
    reversal: reversalFilter(bars.value, marketCap),
    summary: signalSummary(signals),
    caveats: [
      'The five signals all measure trend and are highly correlated, so their counts inflate: a 5/5 tally is closer to one confirmation counted five times. tally.composite is their mean and is the number to threshold on.',
      'reversal is NOT in the composite. Its score reads the opposite way to a signal score — negative means the name has already run — and it answers "is this too late to chase" over about a month, not "is this a good entry today".',
      'meanReversion is a second price-derived signal family; independence from trend has not been measured — it answers a different question (has this run too far from its own recent history) than the trend family does (is this trending). Do not average it into tally.composite; read the two composites separately.',
    ],
  });
}

async function toolGetCorrelation(input: Record<string, unknown>): Promise<string> {
  const { symbol } = input as { symbol: string };
  const result = await correlationGate(symbol);
  return JSON.stringify({
    symbol,
    maxCorrelation: result.maxCorrelation == null ? null : parseFloat(result.maxCorrelation.toFixed(3)),
    minCorrelation: result.minCorrelation ?? null,
    mostNegativelyCorrelatedWith: result.mostNegativelyCorrelatedWith ?? null,
    measuredPairs: result.measuredPairs ?? 0,
    missingSymbols: result.missingSymbols ?? [],
    mostCorrelatedWith: result.mostCorrelatedWith,
    recommendation: !result.allowed ? 'SKIP' : result.sizeMultiplier < 1.0 ? 'REDUCE' : 'OK',
    sizeMultiplier: result.sizeMultiplier,
    detail: result.detail,
  });
}

/** Thin: the arithmetic lives in `strategy/exposure.ts`, rounding is the only thing done here. */
async function toolGetExposure(): Promise<string> {
  const e = await exposure();
  const r = (n: number, dp = 2) => parseFloat(n.toFixed(dp));

  return JSON.stringify({
    at: e.at,
    equity: r(e.equity),
    positions: e.positions.map(p => ({
      symbol: p.symbol,
      qty: p.qty,
      marketValue: r(p.marketValue),
      weightPct: r(p.weightPct),
      sector: p.sector,
    })),
    grossDeployedPct: r(e.grossDeployedPct),
    cashPct: r(e.cashPct),
    maxWeightPct: r(e.maxWeightPct),
    maxWeightSymbol: e.maxWeightSymbol,
    hhi: r(e.hhi, 3),
    bySector: Object.fromEntries(
      Object.entries(e.bySector).map(([k, v]) => [k, { symbols: v.symbols, weightPct: r(v.weightPct) }]),
    ),
    maxSectorWeightPct: r(e.maxSectorWeightPct),
    maxSectorName: e.maxSectorName,
    correlations: e.correlations.map(c => ({ a: c.a, b: c.b, corr: r(c.corr, 3) })),
    maxHeldCorrelation: e.maxHeldCorrelation == null ? null : r(e.maxHeldCorrelation, 3),
    maxHeldPair: e.maxHeldPair,
    caveats: e.caveats,
  });
}

/**
 * Two projections of ONE cached fetch (`src/collect/fundamentals.ts`): the catalysts here, the
 * measurements below. Thin on purpose — every unit conversion and every caveat is decided in the
 * mapper, so there is one place where a number's meaning is fixed.
 *
 * No `error` field on a symbol Yahoo simply has nothing for: `logger.ts` short-circuits any
 * result carrying `error` to `ERROR: …`, which would make an ETF's perfectly normal answer read
 * as a failed call. A thrown fetch still surfaces as an error, via the executor's catch.
 */
async function toolGetCalendar(input: Record<string, unknown>): Promise<string> {
  const symbol = String(input.symbol ?? '').toUpperCase();
  const f = await getFundamentals(symbol);
  return JSON.stringify({
    symbol: f.symbol,
    ...f.calendar,
    fetchedAt: f.fetchedAt ?? null,
    source: f.source,
    caveats: f.caveats,
  });
}

async function toolGetFundamentals(input: Record<string, unknown>): Promise<string> {
  const symbol = String(input.symbol ?? '').toUpperCase();
  const f = await getFundamentals(symbol);
  return JSON.stringify({
    symbol: f.symbol,
    crowding: f.crowding,
    liquidity: f.liquidity,
    balanceSheet: f.balanceSheet,
    revisions: f.revisions,
    modulesPresent: f.modulesPresent,
    fetchedAt: f.fetchedAt ?? null,
    source: f.source,
    caveats: f.caveats,
  });
}

export interface AccountSnapshot {
  equity: number;
  cash: number;
  buyingPower: number;
  startOfDayEquity: number | null;
  dailyPnL: number | null;
  dailyPnLPct: number | null;
  lossLimitPct: number;
  lossLimitBreached: boolean | null;
  lossLimitUnmeasurable?: string;
  maxPositions: number;
}

/**
 * Shared by the `get_account` tool and the cycle-context header, so the two never compute the
 * daily-loss verdict two ways.
 */
export async function getAccountSnapshot(): Promise<AccountSnapshot> {
  const account = await readAccount();
  const risk = getPolicy().risk;

  // The daily reset used to happen HERE, on the first account call of each day, which made
  // the baseline of the daily loss limit depend on whether the model chose to call a tool.
  // It is now `ensureDailyReset()` at the top of every scheduler tick — deterministic, and
  // keyed off the ET date rather than the UTC one.
  // The baseline is reported RAW, and so is the verdict. This used to read
  // `getState().startOfDayEquity || account.equity`, which meant that with no baseline yet the
  // model was handed `dailyPnLPct: 0, lossLimitBreached: false` — a manufactured flat day. Of
  // the three sites that made that substitution this was the worst, because the other two only
  // failed to stop a decision while this one fed a made-up number into it. `null` says "unknown",
  // which is a thing the model can reason about; `0` is not.
  const startEquity = getState().startOfDayEquity;
  const daily = dailyLossStatus(account.equity, startEquity, risk.maxDailyLossPct);
  const measurable = daily.state !== 'unmeasurable';

  return {
    equity: account.equity,
    cash: account.cash,
    buyingPower: account.buyingPower,
    startOfDayEquity: measurable ? startEquity : null,
    dailyPnL: measurable ? parseFloat((account.equity - startEquity).toFixed(2)) : null,
    dailyPnLPct: daily.dayPnLPct === null ? null : parseFloat(daily.dayPnLPct.toFixed(2)),
    lossLimitPct: risk.maxDailyLossPct * 100,
    lossLimitBreached: measurable ? daily.state === 'breached' : null,
    // Present only when there is nothing to measure, and it says what is blocked as well as why:
    // entries are refused while this is set, exits are not.
    lossLimitUnmeasurable: measurable
      ? undefined
      : `${daily.reason}. Entries are blocked until the daily reset establishes a baseline; exits are unaffected.`,
    maxPositions: risk.maxPositions,
  };
}

async function toolGetAccount(): Promise<string> {
  return JSON.stringify(await getAccountSnapshot());
}

/**
 * What this system places at the venue, stated once because both the tool and the cycle context
 * have to say it, and it is the fact the model got wrong in both directions.
 *
 * It used to say "only market orders", which was true and is now false: entries arm a real
 * resting sell stop. The correction that matters is the one about IDENTITY — the id, not the
 * type, is what says whose order it is.
 */
const VENUE_STOPS_CAVEAT =
  'This system queues entry/exit orders and manages protective stops and targets. A stop whose brokerOrderId matches the position\'s stopOrderIdRecordedHere is this system\'s own, placed from the recorded stopLevel; any other order listed here was placed outside this system. The two facts stay separate on purpose: stopLevelRecordedHere is what the stop detector compares the price against while this process runs, and venueStop is what protects the position when it is not running. Crypto can have no venue stop at all — the venue rejects a plain stop on a coin.';

export interface BrokerOrderView {
  /** Every order resting at the venue, ungrouped. */
  orders: OpenOrder[];
  byPosition: Array<{
    symbol: string;
    qty: number;
    /** The level the `stop_breach` detector compares the price against, while this runs. */
    stopLevelRecordedHere: number | null;
    /** The order id this system believes its own stop rests under, if it armed one. */
    stopOrderIdRecordedHere: string | null;
    /**
     * The stop actually resting at the venue, and whether it is this system's.
     *
     * `null` means NOTHING protects this position when the process is down. That is the fact
     * worth surfacing, and it stays a separate field from `stopLevelRecordedHere` rather than
     * being merged into "has a stop", because which place the stop lives in is the question.
     */
    venueStop: { brokerOrderId: string; level: number; isOurs: boolean } | null;
    orders: OpenOrder[];
  }>;
  /** Resting orders with no matching open position — a buy waiting to fill, or an orphan. */
  ordersWithoutPosition: OpenOrder[];
  /**
   * Symbols where a stop exists in both places and the two levels differ — which is TWO
   * different situations, and reading them as one was the old shape's mistake.
   *
   *  - `kind: 'ours'` — the venue stop is this system's own, and state disagrees with it about
   *    the level. That is a DEFECT: one order, two accounts of it. A tighten that the venue
   *    accepted while the state write failed, or the reverse.
   *  - `kind: 'other_actor'` — two real levels, set by two actors, both standing. Not a defect;
   *    the earlier one will fire first and neither is wrong.
   */
  stopMismatches: Array<{
    symbol: string;
    recordedHere: number;
    atVenue: number;
    kind: 'ours' | 'other_actor';
  }>;
}

/**
 * The join between the venue's order book, the open positions, and this system's own recorded
 * stop levels — one implementation, because the tool and the cycle context must not be able to
 * disagree about it. The three facts stay SEPARATE in the result: nothing here collapses "has a
 * stop somewhere" into a single boolean, since which place the stop lives in is the whole
 * question.
 */
export async function brokerOrderView(): Promise<BrokerOrderView> {
  const [orders, positions] = await Promise.all([
    readOrders(),
    readPositions(),
  ]);
  const snapshots = getState().positionSnapshots;

  const claimed = new Set<string>();
  const byPosition = positions.map(p => {
    const key = canonicalSymbol(p.symbol);
    const mine = orders.filter(o => canonicalSymbol(o.symbol) === key);
    mine.forEach(o => claimed.add(o.id));

    const snap = Object.values(snapshots).find(s => canonicalSymbol(s.symbol) === key);
    const recordedId = snap?.stopOrderId ?? null;

    // Ours FIRST, by id, before falling back to "any resting stop". On a position carrying both
    // this system's stop and a hand-placed one, taking whichever came back first would report
    // someone else's level as ours and call a perfectly consistent state a mismatch.
    const resting = mine.filter(
      o => o.side === 'sell' && (o.type === 'stop' || o.type === 'stop_limit') && o.stopPrice != null,
    );
    const ours = recordedId ? resting.find(o => o.id === recordedId) : undefined;
    const chosen = ours ?? resting[0];

    return {
      symbol: p.symbol,
      qty: p.qty,
      stopLevelRecordedHere: snap?.stopLevel ?? null,
      stopOrderIdRecordedHere: recordedId,
      venueStop: chosen
        ? { brokerOrderId: chosen.id, level: chosen.stopPrice!, isOurs: chosen.id === recordedId }
        : null,
      orders: mine,
    };
  });

  const stopMismatches: BrokerOrderView['stopMismatches'] = [];
  for (const row of byPosition) {
    if (row.stopLevelRecordedHere == null || row.venueStop == null) continue;
    // A cent of tolerance: the same level rounded differently is not a disagreement.
    if (Math.abs(row.venueStop.level - row.stopLevelRecordedHere) > 0.01) {
      stopMismatches.push({
        symbol: row.symbol,
        recordedHere: row.stopLevelRecordedHere,
        atVenue: row.venueStop.level,
        kind: row.venueStop.isOurs ? 'ours' : 'other_actor',
      });
    }
  }

  return {
    orders,
    byPosition,
    ordersWithoutPosition: orders.filter(o => !claimed.has(o.id)),
    stopMismatches,
  };
}

async function toolGetOpenOrders(): Promise<string> {
  const view = await brokerOrderView();

  const caveats = [VENUE_STOPS_CAVEAT];
  for (const m of view.stopMismatches) {
    caveats.push(
      m.kind === 'ours'
        ? `${m.symbol}: THIS SYSTEM'S OWN stop rests at the venue at $${m.atVenue} while the level recorded here is $${m.recordedHere}. One order, two accounts of it — the venue's is the one that will actually fire. This is a defect, not two actors; report it rather than trading around it.`
        : `${m.symbol}: stop recorded here is $${m.recordedHere} and a stop order placed OUTSIDE this system rests at the venue at $${m.atVenue}. Both are real; they are different levels set by different actors, and the higher one fires first.`,
    );
  }

  // A recorded level with nothing resting behind it means the position is protected only while
  // this process runs. Said out loud, because a quiet `venueStop: null` in a JSON blob is the
  // kind of absence that reads as "fine".
  const naked = view.byPosition.filter(r => r.stopLevelRecordedHere != null && r.venueStop == null);
  if (naked.length > 0) {
    caveats.push(
      `No stop is resting at the venue for ${naked.map(r => r.symbol).join(', ')}. `
      + `The recorded level is watched by the breach detector, which only watches while this `
      + `process is running — these positions are unprotected overnight and through a crash. `
      + `For a crypto pair that is permanent (the venue rejects a plain stop on a coin); for an `
      + `equity the stop sweep retries every minute, so it is either very new or being refused.`,
    );
  }
  const unrecognised = view.orders.filter(o => o.type === 'other');
  if (unrecognised.length > 0) {
    caveats.push(
      `Order types this system does not model, reported verbatim: ${unrecognised.map(o => `${o.symbol} ${o.rawType}`).join(', ')}.`,
    );
  }

  return JSON.stringify({
    restingOrderCount: view.orders.length,
    byPosition: view.byPosition,
    ordersWithoutPosition: view.ordersWithoutPosition,
    caveats,
  });
}

async function toolGetPositions(): Promise<string> {
  const positions = await readPositions();
  return JSON.stringify({
    count: positions.length,
    maxPositions: getPolicy().risk.maxPositions,
    positions: positions.map(p => ({
      symbol: p.symbol,
      qty: p.qty,
      avgCost: p.avgCost,
      marketValue: p.marketValue,
      unrealizedPnL: p.unrealizedPnL,
    })),
  });
}

/**
 * Which machine event an order answers.
 *
 * The model is asked to pass the id, and when it does that is authoritative. When it does
 * not, infer only from an UNAMBIGUOUS situation: exactly one unacked event for the symbol.
 * With two open events on one symbol a guess would attribute the decision to the wrong
 * one, and a wrong link in the history is worse than no link at all.
 */
function resolveEventId(explicit: string | undefined, symbol: string): string | null {
  if (explicit) return explicit;
  // Canonical: events carry the VENUE's spelling (they are built from `TickData`), while the
  // symbol here is whatever the model typed. `===` silently found no event for `BTC/USD` and
  // returned an unlinked decision, which is the same outcome as an ambiguous match and so
  // was indistinguishable from one.
  const wanted = canonicalSymbol(symbol);
  const forSymbol = getPendingEvents().filter(e => e.symbol != null && canonicalSymbol(e.symbol) === wanted);
  return forSymbol.length === 1 ? forSymbol[0].id : null;
}

/**
 * Turn a typed refusal into a journal record and a tool result the model can read.
 *
 * A refused intent IS a decision, and the history has to hold it: without this, "why did
 * it not enter NVDA on the breakout" has no answer — the intent existed, something
 * refused it, and the only trace was a tool result that scrolled out of context.
 *
 * Only guard refusals (`veto`) arrive here: these tools queue an order and never call the
 * broker, so a broker refusal is handled by the order executor instead.
 *
 * Returns `null` for anything else, so an unexpected error keeps travelling up to
 * `executeTraderTool` rather than being recorded as a decision nobody made.
 */
function journalRefusal(
  err: unknown,
  fields: Partial<DecisionInput> & { rationale: string },
): string | null {
  if (err instanceof GuardRejection) {
    recordDecision(decision('veto', 'guard', { ...fields, vetoRule: err.rule, venueMessage: err.venueMessage }));
    return JSON.stringify({
      error: err.message, rejectedBy: 'guard', rule: err.rule, venueMessage: err.venueMessage,
    });
  }

  return null;
}

/**
 * Retrofit baselines onto a position that was opened without them.
 *
 * This is the only write path for `stopLevel` and `takeProfitLevel` on a position that
 * already exists. `openPositionSnapshot` refuses to
 * overwrite, and the entry flow never runs for positions that predated this system or were
 * opened by an external tool — so this goes through `upsertPositionSnapshot`, which can
 * create. It used to write through `patchPositionSnapshot`, which returns early when no
 * snapshot exists: for the externally-opened position this tool exists for, it wrote
 * nothing and still returned `{ ok: true }`.
 *
 * The stop is validated against the CURRENT price, not the entry price. An inherited
 * position can be far underwater, and every sane stop on it is then above the old entry —
 * validating against entry would reject exactly the levels worth setting.
 *
 * BEHAVIOUR CHANGE, and the one worth knowing about: this used to accept any stop below the
 * current price, in either direction, so the same tool that tightened risk could widen it. It is
 * now TIGHTEN-ONLY. A stop may be raised or restated; moving it down is refused as
 * `stop_loosened`, and the refusal is journalled with that rule name so
 * `grep '"vetoRule":"stop_loosened"'` can answer "how often did the model try to widen its risk"
 * months later. Widening a stop as a position moves against you is the mechanism by which a small
 * loss becomes a large one, and it always has a reason at the time.
 *
 * The venue stop moves with the recorded level, which is the point of the whole feature: one
 * number, in both places. It is moved AFTER the state write and its failure is reported rather
 * than thrown — the recorded level and its detector are the fallback, and losing that write over
 * a venue refusal would be the worse outcome.
 */
async function toolAnnotatePosition(input: Record<string, unknown>): Promise<string> {
  const { symbol, stopLoss, takeProfit, thesis } = input as {
    symbol: string; stopLoss?: number; takeProfit?: number; thesis: string;
  };
  const removeTarget = input.removeTarget === true;
  // Removing a target lets a winner run with no exit above the price: the operator's call, never
  // the model's own — same rule as an operator_request exit.
  if (removeTarget && (agentContext.getStore()?.actorId ?? 'system') === 'system') {
    return JSON.stringify({ ok: false, error: 'removeTarget needs an instruction from the operator. A scheduled review may lower a target, not remove it.' });
  }

  const validated = await validateAnnotation({ symbol, stopLoss, takeProfit, removeTarget, thesis });
  if (!validated.ok) return validated.response;

  // Automation level gates stop and target moves exactly like entry and exit — no exemption
  // for "protective" tightening. `stopLoss` is always present on this tool; `takeProfit` is
  // gated separately since a call may only be touching the stop.
  const stopManual = automationLevel('stop_adjust') === 'manual';
  const targetManual = (validated.takeProfit != null || removeTarget) && automationLevel('target_adjust') === 'manual';



  // Nothing is recorded or moved yet — `orderExecutor.ts` re-validates from these exact
  // raw inputs and calls `actAnnotation` itself once a human decides.
  const action = createOrder({
    kind: stopManual || !targetManual ? 'stop_adjust' : 'target_adjust',
    automatic: !stopManual && !targetManual,
    symbol: validated.symbol,
    venue: config.venue,
    params: { symbol, stopLoss: validated.stopLoss, takeProfit: takeProfit ?? null, ...(removeTarget ? { removeTarget: true } : {}), thesis },
    reason: thesis,
    timeoutMs: getPolicy().automation.timeoutMs,
  });
  return JSON.stringify({
    ok: true, pending: ['pending','approved','executing','submitted','partial','unknown'].includes(action.status), status: action.status, orderId: action.id,
    symbol: validated.symbol, stopLoss: validated.stopLoss, takeProfit: validated.takeProfit, ...(removeTarget ? { removeTarget: true } : {}),
    note: `Adjustment queued as ${action.id}. ${action.automatic ? 'Automatic execution is enabled.' : 'Human approval is required.'} Broker confirmation will be reported separately.`,
  });
}

async function toolExecuteEntry(input: Record<string, unknown>): Promise<string> {
  const { symbol, qty, price, stopLoss, takeProfit, atr, eventId } = input as {
    symbol: string; qty: number; price: number; stopLoss: number; takeProfit: number;
    atr: number; eventId?: string;
  };
  const why = String(input.reason ?? '').trim();
  const invalidation = String(input.invalidation ?? '').trim();
  if (why.length < 20) return JSON.stringify({ ok: false, error: 'reason must say, in a sentence, why you are buying now and what measured evidence supports it.' });
  if (invalidation.length < 10) return JSON.stringify({ ok: false, error: 'invalidation is required: the condition that would mean the entry reason is no longer true.' });
  // One string so the journal, RECENT DECISIONS and the assistant all carry both halves.
  const thesis = validateThesis(input.thesis as EntryThesis, canonicalSymbol(symbol));
  const observationIds = [...new Set(thesis.premises.flatMap(p => p.evidenceIds))];
  const evidence = validateEvidenceIds(observationIds, canonicalSymbol(symbol));
  const supporting = evidence.filter(e => e.tool === 'get_position_review' && Date.now() - Date.parse(e.recordedAt) <= 15 * 60000);
  if (!supporting.length) return JSON.stringify({ ok: false, error: 'Read a fresh candidate get_position_review dossier before entering' });
  const current = supporting.at(-1)!;
  if (current.data.policyHash !== getPolicyHash()) return JSON.stringify({ ok: false, error: 'Strategy changed since the candidate dossier; refresh it' });
  if (current.data.positionKnown !== true || current.data.holding) return JSON.stringify({ ok: false, error: 'Candidate dossier must confirm that this symbol is not held' });
  const status = evaluatePremises(thesis, current.data.metrics);
  if (status.status === 'contradicted') return JSON.stringify({ ok: false, error: 'A recorded entry premise is already contradicted', thesisStatus: status });
  if (status.premises.some(p => p.metric !== 'qualitative' && p.status === 'unknown')) return JSON.stringify({ ok: false, error: 'A numeric entry premise is not currently measured', thesisStatus: status });
  const earnings = current.data.fundamentals?.calendar.daysUntil;
  if (earnings != null && earnings >= 0 && earnings <= thesis.horizonDays && !thesis.catalystRiskAccepted) return JSON.stringify({ ok: false, error: 'Earnings fall within the holding horizon; state whether that gap risk is accepted' });
  const reason = `${why} Invalidated if: ${invalidation}`;
  try {
    const result = await enterPosition({ symbol, signal: 'buy', price, stopLoss, takeProfit, atr, reason, thesis, observationIds, contextVariant: 'decision-context-v1' }, qty, resolveEventId(eventId, symbol) ?? undefined);
    return JSON.stringify({ ok: true, pending: ['pending','approved','executing','submitted','partial','unknown'].includes(result.status), symbol, ...result, note: 'Order queued. Read its status to distinguish approval, submission, and fills.' });
  } catch (err) { const refusal = journalRefusal(err, { symbol, rationale: reason, qty, price }); if (refusal) return refusal; throw err; }
}

/** Whether `text` names `symbol` as a word, ignoring case and the share-class separator. */
export function mentionsSymbol(text: string, symbol: string): boolean {
  const key = canonicalSymbol(symbol).replace(/[^A-Z0-9]/g, '');
  const words = text.toUpperCase().split(/[^A-Z0-9./-]+/).map(w => w.replace(/[^A-Z0-9]/g, ''));
  return words.includes(key);
}

async function toolExecuteExit(input: Record<string, unknown>): Promise<string> {
  const { symbol, basis, qty, eventId } = input as { symbol: string; basis?: ExitBasis; qty?: number; eventId?: string };
  const stated = String(input.reason ?? '').trim();
  const refuse = (error: string) => JSON.stringify({ ok: false, error });
  if (!basis || !EXIT_BASES.includes(basis)) return refuse(`basis is required: one of ${EXIT_BASES.join(', ')}.`);
  if (stated.length < 20) return refuse('reason must say, in a sentence, what changed since the last hold.');
  if (HOLD_LANGUAGE.test(stated)) return refuse('reason describes keeping the position, but execute_exit sells it. If you mean to hold, do not exit — record the hold with ack_event. If you mean to sell, state why.');
  if (basis === 'operator_request') {
    const ctx = agentContext.getStore();
    if ((ctx?.actorId ?? 'system') === 'system') {
      return refuse('operator_request needs an instruction from the operator. This cycle is a scheduled review; choose the basis that actually applies, or hold.');
    }
    // A relayed instruction counts only for a stock the operator named in their own words —
    // the assistant's summary alone cannot make a sale "operator-directed".
    const request = ctx?.requestId ? getRequest(ctx.requestId) : undefined;
    const origin = request && operatorOrigin(request);
    if (origin != null && !mentionsSymbol(origin, symbol)) {
      return refuse(`operator_request needs the operator to have asked about ${canonicalSymbol(symbol)}. Their message did not name it; choose the basis that actually applies, or hold.`);
    }
  }
  const observationIds = input.evidenceIds as string[] | undefined;
  if (['thesis_broken','risk_reduction'].includes(basis) && !observationIds?.length) return refuse('Discretionary exits require the observation IDs showing what changed');
  if (observationIds?.length) validateEvidenceIds(observationIds, canonicalSymbol(symbol));
  const reason = `${basis.replace('_', ' ')}: ${stated}`;
  try {
    const result = await exitPosition(symbol, reason, qty, resolveEventId(eventId, symbol) ?? undefined, observationIds);
    return JSON.stringify({ ok: true, pending: ['pending','approved','executing','submitted','partial','unknown'].includes(result.status), symbol, ...result, note: 'Exit queued. Existing protection is preserved until execution.' });
  } catch (err) { const refusal = journalRefusal(err, { symbol, rationale: reason, qty }); if (refusal) return refusal; throw err; }
}


function toolGetOrders(input: Record<string, unknown>): string {
  const { symbol, includeDecided } = input as { symbol?: string; includeDecided?: boolean };
  const all = includeDecided ? listOrders() : pendingOrders();
  const filtered = symbol ? all.filter(p => sameSymbol(p.symbol, symbol)) : all;
  return JSON.stringify({
    count: filtered.length,
    actions: filtered.map(p => ({
      id: p.id,
      kind: p.kind,
      symbol: p.symbol,
      params: p.params,
      reason: p.reason,
      status: p.status,
      createdAt: p.createdAt,
      expiresAt: p.expiresAt,
      automatic: p.automatic,
      requestId: p.requestId,
      requestedBy: p.requestedBy,
      decidedBy: p.decidedBy,
      rejectReason: p.rejectReason,
      result: p.result,
    })),
  });
}

/**
 * All-clears are grouped to their ids: after a feed outage there can be dozens (50 on
 * 2026-10-12, 34k of a 41k-character result), and a result over the context bound made the
 * model page through it 4000 characters a round — rounds that ran reviews out of time. The id
 * is all an ack needs; `kind` brings back the full evidence when it matters.
 */
function toolGetPendingEvents(input: Record<string, unknown>): string {
  const events = getPendingEvents();
  if (typeof input.kind === 'string' && input.kind) return JSON.stringify({ events: events.filter(e => e.kind === input.kind) });
  const allClears: Record<string, string[]> = {};
  for (const e of events) {
    if (e.kind !== 'condition_resolved') continue;
    (allClears[String(e.evidence.resolvedKind ?? 'unknown')] ??= []).push(e.id);
  }
  return JSON.stringify({
    events: events.filter(e => e.kind !== 'condition_resolved'),
    ...(Object.keys(allClears).length ? { allClears: { note: 'condition_resolved event ids, grouped by the condition that cleared. Ack each id; get_pending_events({ kind: "condition_resolved" }) has their full evidence.', ...allClears } } : {}),
  });
}

/**
 * How far a given id's timestamp may sit from a pending event's before it is NOT treated as
 * a mis-copy of it. Ids are `kind:symbol:firedAt` with millisecond timestamps, and a model
 * copying 24 characters of digits does get one wrong (an observed `.842Z` for `.814Z`). Kept
 * well under the shortest gap at which the same kind+symbol can fire again — one tick, never
 * below `immutable.minTickIntervalMs` (30s) — so the near-match can only ever be the event
 * the caller was looking at, never a newer one of the same kind it has not seen yet.
 */
const ACK_ID_TOLERANCE_MS = 10_000;

/**
 * The pending event an ack id refers to: an exact match, or else the ONE pending event with
 * the same kind and symbol whose timestamp is within `ACK_ID_TOLERANCE_MS`. Anything looser
 * would let a stale id from an earlier cycle silently answer a fresh event.
 */
function resolveAckId(id: string): { id: string; symbol: string | null; corrected: boolean } | { candidates: string[] } {
  const pending = getPendingEvents();
  const exact = pending.find((e) => e.id === id);
  if (exact) return { id: exact.id, symbol: exact.symbol, corrected: false };

  // `kind:symbol:` — the timestamp after it has colons of its own, so split off two fields only.
  const m = /^([^:]+):([^:]+):(.+)$/.exec(id);
  const sameKey = m ? pending.filter((e) => e.kind === m[1] && (e.symbol ?? '-') === m[2]) : [];
  const givenAt = m ? Date.parse(m[3]) : NaN;
  const near = Number.isFinite(givenAt)
    ? sameKey.filter((e) => Math.abs(Date.parse(e.firedAt) - givenAt) <= ACK_ID_TOLERANCE_MS)
    : [];
  if (near.length === 1) return { id: near[0].id, symbol: near[0].symbol, corrected: true };
  return { candidates: sameKey.map((e) => e.id) };
}

/**
 * Refused once while the trader has looked at a plan, or decided to buy or sell, without closing
 * it: the reason should be the trader's, not a placeholder. A second sleep always ends the cycle,
 * and the cycle end journals whatever is still open in the system's own words.
 */
function toolSleep(input: Record<string, unknown> = {}): string {
  const requestId = agentContext.getStore()?.requestId;
  if (requestId && !sleepRefusedBefore(requestId)) {
    const open = unresolvedDecisions(requestId);
    const unanswered = operatorAsked(requestId) && !String(input.answer ?? '').trim();
    if (open.length || unanswered) return JSON.stringify({ ok: false,
      error: [
        unanswered ? 'The operator asked you something this cycle and is waiting for a reply. Call sleep again with `answer`: what you did about their request, or what blocked it and what they can do instead.' : '',
        open.length ? 'Decisions are still open. For each one, record_candidate_review / record_position_review with your reason, send the order, or — for a candidate you cannot judge yet — request_research(symbol) for a full review. For an under-invested account with no scan, run get_watchlist_scan.' : '',
        'Calling sleep again ends the cycle anyway' + (open.length ? ' and journals open decisions as "no reason recorded".' : '.'),
      ].filter(Boolean).join(' '),
      ...(open.length ? { open: open.map(u => ({ symbol: u.symbol, problem: u.problem })) } : {}) });
  }
  return JSON.stringify({ ok: true });
}

function operatorAsked(requestId: string): boolean { return isOperatorRequest(getRequest(requestId)); }

function toolAckEvent(input: Record<string, unknown>): string {
  const { id: givenId, disposition, note, orderId } = input as {
    id: string; disposition: AckDisposition; note?: string; orderId?: string;
  };
  // Resolved before the ack: `ackEvent` deletes from `pending`, so afterwards there is no
  // event left to ask which symbol it was about.
  const resolved = resolveAckId(givenId);
  if ('candidates' in resolved) {
    // Reported rather than swallowed: a hallucinated id must not read as a handled event,
    // or the escalation ladder keeps climbing while the model believes it answered. The
    // pending ids of the same kind+symbol go back with it so a retry needs no extra call.
    return JSON.stringify({
      ok: false,
      error: 'unknown or already-acked event id',
      ...(resolved.candidates.length
        ? { pendingIdsForThisKindAndSymbol: resolved.candidates }
        : { hint: 'no pending event of this kind and symbol — it may already be acked; get_pending_events lists what is still open' }),
    });
  }
  const { id, symbol, corrected } = resolved;
  const firedAt = getPendingEvents().find(e => e.id === id)?.firedAt;

  // Hold or skip is a fact, not the model's wording: held when answered means it kept the position.
  const held = symbol != null && (!!getPositionSnapshot(symbol)
    || Object.values(getLastTick()?.positions ?? {}).some(p => sameSymbol(p.symbol, symbol)));
  // An urgent event acked as observed stays open and re-wakes the trader, which is right for a
  // position it holds. For a stock it does not hold, "acknowledged" is the whole answer: KO's one
  // entry signal woke the trader 23 times, and LLY's drop alerts 128 times after it was sold.
  if (!ackEvent(id, disposition, note, orderId, { closeObserved: symbol != null && !held })) {
    return JSON.stringify({ ok: false, error: 'unknown or already-acked event id' });
  }

  // `acting` writes nothing: the entry or exit that follows records the same
  // `triggerEventId`, and journalling here too would count one decision twice.
  //
  // `ignoring` always writes — skipping a signal or overriding a stop is a consequential
  // non-action and must survive cycle boundaries.
  //
  // `acknowledged` only writes when the trader supplied a note, the event has a symbol, and the
  // symbol is not held (a "skip"; for a held stock see below).
  // Two classes are always silent even with a note:
  //  - heartbeat events (symbol: null) — portfolio state summaries repeat the cycle
  //    context verbatim and are derived fresh every cycle; nothing to preserve.
  //  - feed/infrastructure events (data_stale, data_health) on symbols with no position —
  //    the only content is "we don't hold this", derivable from get_positions.
  // `ignoring` requires a note — fall back to a schema-valid sentinel if none supplied.
  const isHeartbeat = id.startsWith('heartbeat:');
  const shouldJournal =
    disposition === 'ignoring' ||
    (disposition === 'acknowledged' && !isHeartbeat && symbol != null && note != null && note.trim() !== '');

  // A routine "kept it" on a held stock is not journalled: the note stays on the alert and the
  // position review writes the hold row when its decision changes. Declining an alert on a held stock still is.
  // One row per event: re-answering the same event is not a new decision.
  const alreadyJournalled = shouldJournal && readDecisions({ filter: r => r.triggerEventId === id, limit: 1 }).length > 0;
  if (shouldJournal && !alreadyJournalled && !(held && disposition === 'acknowledged')) {
    recordDecision(decision(held ? 'hold' : 'skip', 'trader', {
      symbol,
      triggerEventId: id,
      rationale: note ?? `${disposition}: no note supplied`,
    }));
  }

  logger.info(`[TraderTool] ack ${id}${corrected ? ` (given as ${givenId})` : ''} — ${disposition}${note ? `: ${note}` : ''}`);
  // Said back when corrected, so the model copies the real id next time instead of
  // learning that its mis-copy was the right one.
  // A closed trade is the moment there is an outcome to learn from. The ack still stands; the
  // reminder is so that "acked with a summary" stops being where the learning ends.
  const reminder = id.startsWith('review_ready:') && firedAt && !listLessons(100, true).some(l => l.at >= firedAt)
    ? 'No lesson saved for this closed trade. If it taught you anything about the stock, your own behaviour, or a mistake, call write_lesson now — otherwise it is forgotten next cycle.'
    : undefined;
  return JSON.stringify({ ok: true, id, disposition, ...(corrected ? { correctedFrom: givenId } : {}), ...(reminder ? { reminder } : {}) });
}

const DECISION_KINDS = new Set(['entry', 'exit', 'hold', 'skip', 'adjustment', 'veto', 'rejected']);

function toolGetJournal(input: Record<string, unknown>): string {
  const symbol = input.symbol as string | undefined;
  const limit = Math.min(200, Math.max(1, (input.limit as number | undefined) ?? 20));
  const kinds = Array.isArray(input.kinds) ? input.kinds.map(String) : null;
  if (kinds?.some(k => !DECISION_KINDS.has(k))) throw new Error(`kinds must be among ${[...DECISION_KINDS].join(', ')}`);
  const time = (key: string) => {
    if (input[key] == null) return null;
    const t = Date.parse(String(input[key]));
    if (!Number.isFinite(t)) throw new Error(`${key} must be an ISO date or time`);
    return t;
  };
  const since = time('since'), until = time('until');
  const named = [...(symbol ? [symbol] : []), ...(Array.isArray(input.symbols) ? input.symbols.map(String) : [])].filter(s => s.trim());
  if (input.latestPerSymbol) {
    if (!named.length) throw new Error('latestPerSymbol needs symbols (or symbol)');
    return JSON.stringify({ order: 'as asked', symbols: latestDecisionPerSymbol(named, { kinds }) });
  }
  const keys = named.length ? new Set(named.map(canonicalSymbol)) : null;
  const matches = (r: DecisionRecord) => {
    const at = Date.parse(r.at);
    return (!keys || (r.symbol != null && keys.has(canonicalSymbol(r.symbol)))) && (!kinds || kinds.includes(r.kind))
      && (since == null || at >= since) && (until == null || at < until);
  };
  // Newest first in journal order, so `before` is an exact position rather than a timestamp
  // that two decisions in the same millisecond could share.
  const rows = readDecisionsNewestFirst();
  let from = 0;
  if (input.before != null) {
    from = rows.findIndex(r => r.id === String(input.before)) + 1;
    if (from === 0) throw new Error(`Unknown decision id for before: ${input.before}`);
  }
  const page: DecisionRecord[] = [];
  for (let i = from; i < rows.length && page.length <= limit; i++) if (matches(rows[i])) page.push(rows[i]);
  page.reverse();
  // One more than asked for (the loop above stops at limit + 1), to know whether an older page exists.
  const more = page.length > limit;
  // Null fields dropped: most of a hold record is nulls, and they cost the room below.
  // brief: each decision cut to when / what / the whole reason / the numbers it was based on.
  const records = (more ? page.slice(1) : page)
    .map(r => input.brief ? decisionItem(r) : Object.fromEntries(Object.entries(r).filter(([, v]) => v !== null)));
  // Oldest first, and the turn runner cuts an oversized result from the END — which is the
  // newest decision, the one a "why did we sell" question is about. So trim from the front
  // here, inside that bound, and say how much was trimmed.
  // Brief items are small, so their page may run up to just under the inline result limit.
  const BUDGET = input.brief ? INLINE_RESULT_LIMIT - 2000 : 9000;
  let size = 0, start = records.length;
  while (start > 0 && size + JSON.stringify(records[start - 1]).length + 1 <= BUDGET) size += JSON.stringify(records[--start]).length + 1;
  const kept = records.slice(start);
  const oldest = kept[0] as { id?: string } | undefined;
  return JSON.stringify({
    count: kept.length,
    more: more || start > 0,
    ...(oldest?.id && (more || start > 0) ? { nextBefore: oldest.id } : {}),
    ...(start > 0 ? { omittedOlder: start, note: `The ${start} oldest of this page were left out to fit; pass nextBefore as before to read them and everything older.` } : {}),
    ...(input.newestFirst ? { order: 'newest first' } : {}),
    decisions: input.newestFirst ? [...kept].reverse() : kept,
  });
}

async function toolGetPnl(input: Record<string, unknown>): Promise<string> {
  const days = input.days as number | undefined;
  const since = days != null ? new Date(Date.now() - days * 86_400_000) : undefined;
  let positions: Position[] = [], positionsError: string | null = null;
  try { positions = await readPositions(); } catch (err: any) { positionsError = err?.message ?? String(err); }
  const report = pnlReport(readFills(), positions, { symbol: input.symbol as string | undefined, since });
  if (positionsError) report.caveats.unshift(`Positions could not be read from the broker (${positionsError}); unrealized profit is missing and the totals cover realized only.`);
  return JSON.stringify(report);
}

/**
 * Reads only. No network: both inputs are local append-only files, so this costs nothing
 * and can be called mid-cycle without a market-data budget.
 */
function toolGetScorecard(input: Record<string, unknown>): string {
  return JSON.stringify(scorecard({
    symbol: input.symbol as string | undefined,
    days: input.days as number | undefined,
  }));
}

/**
 * The other half of `get_scorecard`, and the reason that one now carries a caveat pointing
 * here: absolute trade statistics cannot say whether the trading beat sitting in the index.
 *
 * Unlike its neighbour this DOES hit the network — the broker's portfolio history and a SPY
 * daily series — so it is a market-data call and not a free local read.
 */
async function toolGetBenchmark(input: Record<string, unknown>): Promise<string> {
  return JSON.stringify(await benchmark({ days: input.days as number | undefined }));
}

/** `get_benchmark`'s single-symbol sibling — one price series, no account leg. */
async function toolGetPriceStats(input: Record<string, unknown>): Promise<string> {
  return JSON.stringify(await symbolStats(String(input.symbol ?? ''), { days: input.days as number | undefined }));
}

/**
 * The write half of the trader's memory, and the only tool whose effect is on a FUTURE cycle
 * rather than this one. No rate limit: the bar is in the prompt, and an identical active
 * lesson is returned rather than saved twice.
 */
function toolWriteLesson(input: Record<string, unknown>): string {
  const id = recordLesson(String(input.lesson ?? ''), input.evidenceIds as string[] ?? [], {
    category: input.category as string | undefined, symbol: input.symbol as string | undefined, supersedes: input.supersedes as string | undefined });
  return JSON.stringify({
    ok: true,
    lessonId: id,
    note: 'Saved. It will appear in the LESSONS block of every future cycle; the operator can edit or retire it.',
  });
}
