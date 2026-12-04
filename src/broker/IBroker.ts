export interface Position {
  assetClass?: 'equity' | 'other';
  symbol: string;
  qty: number;
  avgCost: number;
  marketValue?: number;
  unrealizedPnL?: number;
}

export interface AccountInfo {
  accountId?: string;
  equity: number;
  cash: number;
  buyingPower: number;
  /**
   * Equity at the previous session's close, or `null` when the venue does not report it.
   *
   * The daily loss limit is measured against the start of the day, and the only other source
   * for that number is "whatever equity was when this process happened to start" — which
   * reads a mid-session start as a flat day and switches the limit off. `null` is never to be
   * substituted with `0` or with current equity here; the caller decides what to do without it
   * and says so.
   */
  previousCloseEquity: number | null;
}

export interface OrderRequest {
  clientOrderId?: string;
  timeInForce?: 'day' | 'ioc';
  symbol: string;
  side: 'buy' | 'sell';
  qty: number;
  type: 'market' | 'limit' | 'stop';
  limitPrice?: number;
  /**
   * Trigger price, required for `type: 'stop'` and meaningless otherwise.
   *
   * A resting sell stop is how a position stays protected while this process is not running —
   * the recorded `stopLevel` in `positionSnapshots` is watched once a minute by a detector, and
   * a detector that is not running watches nothing.
   *
   * Crypto cannot use this: Alpaca supports `market`, `limit` and `stop_limit` for crypto and
   * rejects a plain `stop`. `strategy/stopOrders.ts` decides that, so nothing here has to.
   */
  stopPrice?: number;
  /**
   * Eligible to fill in the pre-market and after-hours sessions. Venues accept it only on a
   * whole-share limit order with day duration; this system sets it only outside regular hours.
   */
  extendedHours?: boolean;
}

/**
 * An order resting at the venue, as the venue describes it.
 *
 * This system places market orders and protective sell stops. A stop whose id matches the
 * position's `stopOrderId` is therefore ITS OWN; every other type here, and any stop with an
 * unrecognised id, was placed outside it. Telling those two apart is the job of
 * `brokerOrderView` in `tools/traderTools.ts`, and it matters: one is this system's protection
 * working as designed, the other is a second actor setting a second level.
 *
 * The shape has to be able to say all of that. `type` used to be `'market' | 'limit'` and both
 * mappers coerced into it, which reported a live stop as a limit order and threw its trigger
 * price away.
 */
export interface OpenOrder {
  groupId?: string;
  clientOrderId?: string;
  id: string;
  symbol: string;
  side: 'buy' | 'sell';
  qty: number;
  filled: number;
  type: 'market' | 'limit' | 'stop' | 'stop_limit' | 'trailing_stop' | 'other';
  /**
   * The venue's own word for the type, verbatim. A type this system does not recognise arrives
   * as `other` plus this string, which is honest; coercing it into a known type is not.
   */
  rawType: string;
  limitPrice?: number;
  /** Trigger price for stop and stop-limit orders. */
  stopPrice?: number;
  trailPercent?: number;
  trailAmount?: number;
  /** Time in force, verbatim ('day', 'gtc', 'DAY', 'GTC' — the venues disagree on case). */
  tif?: string;
  status: string;
}

/**
 * One execution, as the venue reports it — the only account of a trade that is not this
 * system's own opinion of it. `execute_entry` records the price the model *expected* and
 * `execute_exit` the mark *before* the sell; neither is what was paid.
 *
 * A single order produces several of these (partial fills), so nothing here is per-order:
 * the round trip is assembled from fills by `src/review/ledger.ts`.
 */
export interface Fill {
  /**
   * The venue's own per-fill id, and the ledger's dedup key.
   *
   * IBKR signals a *correction* with an execId differing from an earlier one only in the
   * digits after the final period (".01" superseded by ".02"), so the ledger keys on the
   * part before that period and keeps the highest suffix. Do not reformat this string.
   */
  execId: string;
  /** What `placeOrder` returned. The join back to the journal's decision record. */
  brokerOrderId: string;
  /** IBKR's durable order id, which survives client sessions where `brokerOrderId` does not. */
  permId: string | null;
  /** Canonical symbol, matching what `getPositions` reports for the same instrument. */
  symbol: string;
  side: 'buy' | 'sell';
  qty: number;
  price: number;
  /**
   * Commissions and fees, `null` when the venue did not tell us — which is NOT zero.
   * Alpaca bills regulatory fees as separate activities, so a fill's fee is genuinely
   * unknown here; reading `null` as `0` would make expectancy incomparable across brokers.
   */
  fee: number | null;
  /** ISO 8601, UTC. */
  at: string;
}

/**
 * A linked stop + take-profit pair for the same shares.
 *
 * The two legs can't be placed as independent sell orders: the venue reserves qty against the
 * first sell order it sees for a symbol, so a second full-qty sell for the same shares is
 * rejected. This is one placement call so the venue links them instead.
 */
export interface OcoRequest {
  clientOrderId?: string;
  symbol: string;
  qty: number;
  stopPrice: number;
  takeProfitPrice: number;
}

export interface ExecutionOrder {
  id: string;
  clientOrderId?: string;
  symbol: string;
  side: 'buy' | 'sell';
  qty: number;
  filledQty: number;
  filledPrice: number | null;
  status: 'open' | 'partial' | 'filled' | 'cancelled' | 'rejected';
}

export interface IBroker {
  /**
   * True when `findOrder(clientOrderId)` returning null PROVES the venue never accepted that
   * order. Alpaca keeps every order it accepted and looks it up by client id, so absence is an
   * answer. TWS only lists what this session has seen, so on IBKR absence proves nothing.
   */
  readonly provesOrderAbsence: boolean;
  getPositions(): Promise<Position[]>;
  getOrder(id: string): Promise<ExecutionOrder | null>;
  findOrder(clientOrderId: string): Promise<ExecutionOrder | null>;
  getAccountInfo(): Promise<AccountInfo>;
  getOpenOrders(): Promise<OpenOrder[]>;
  placeOrder(order: OrderRequest): Promise<{ id: string }>;
  cancelOrder(id: string): Promise<void>;
  /**
   * Move a resting stop's trigger price, and return THE ID THE STOP NOW LIVES UNDER.
   *
   * The return value is not decoration: the venues disagree about identity. Alpaca's
   * `PATCH /v2/orders/{id}` cancels and replaces, minting a NEW id; IBKR's `modifyOrder`
   * amends in place and keeps the old one. A caller that assumed the id was stable would
   * hold a dead id on Alpaca after every tighten, and lose track of the only order
   * protecting the position.
   *
   * Why this exists at all rather than cancel-then-place: that sequence leaves a window with
   * no protection resting anywhere, which is the exact thing a venue stop is for.
   */
  replaceStopOrder(id: string, stopPrice: number): Promise<{ id: string }>;
  /**
   * Place a linked stop + take-profit pair for the same shares. See {@link OcoRequest}.
   *
   * Both ids are returned for the same reason `replaceStopOrder` returns one: whichever leg is
   * later tightened needs an id the caller can hand back to `replaceStopOrder` or
   * `replaceTakeProfitOrder`.
   */
  placeOco(req: OcoRequest): Promise<{ stopOrderId: string; takeProfitOrderId: string }>;
  /**
   * Move a resting take-profit's limit price, and return THE ID THE LEG NOW LIVES UNDER — same
   * identity caveat as `replaceStopOrder` (Alpaca mints a new id, IBKR keeps the old one).
   */
  replaceTakeProfitOrder(id: string, limitPrice: number): Promise<{ id: string }>;
  /**
   * Regular hours, the extended session around them (04:00–09:30 and 16:00–20:00 ET), or closed.
   * The exchanges' night session (Sun–Thu 21:00–04:00 ET) reads `closed`: this app does not
   * trade it (`nightSession()` in core/time.ts is the label flag for it).
   */
  marketSession(): Promise<import('../collect/marketCalendar').VenueSession>;
  /**
   * Recent executions, newest-last.
   *
   * `since` is a HINT, not a contract: an implementation may return fills older than it,
   * and IBKR's cannot honour it at all beyond the current trading day. Callers must be
   * idempotent — the ledger dedups on `execId`, which makes over-fetching free and
   * under-fetching the only real failure. Never treat the result as complete history:
   * TWS serves the current day only.
   */
  getFills(since?: Date): Promise<Fill[]>;
}
