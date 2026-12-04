/**
 * L1 — the trading calendar.
 *
 * Exists for exactly one question: which session is the most recent one that has ALREADY
 * FINISHED? That is the session a daily bar series must contain in order to be current,
 * and it is not a question the clock can answer.
 *
 * `marketSession()` in `core/time.ts` is deliberately clock-only and therefore reports a
 * holiday as `open`. Its own comment argues that bias is the safe one, and for "is this
 * quote feed dead" it is. Here it is the unsafe one: a clock-only rule expects Thursday's
 * bar on the Friday after Thanksgiving, never gets one, and reports every symbol stale
 * through a real trading morning. Roughly nine days a year the system would refuse to
 * score anything.
 *
 * Alpaca's `/v2/calendar` knows both facts a clock cannot: which days hold no session at
 * all (2026-11-26 is simply absent from the response) and which close early (2026-11-27
 * returns `close: "13:00"`). Both measured.
 *
 * Cached because `collectBars` runs once per symbol, in parallel. The cache holds the
 * in-flight PROMISE rather than its resolved value: a value cache is still empty at the
 * moment N parallel collectors all miss it, so the first tick of each day would fire N
 * identical calendar requests.
 */

import { alpacaTrading } from '../core/alpacaHttp';
import { etNow, setTradingDayLookup } from '../core/time';
import { logger } from '../core/logger';

export interface TradingSession {
  /** ET calendar date, "YYYY-MM-DD". */
  date: string;
  /** ET wall time the session ends, "HH:MM" — "13:00" on a half day. */
  close: string;
  /** ET wall time the regular session opens, "HH:MM". */
  open?: string;
  /** ET wall times of the extended session around it, "HH:MM" — "04:00" and "20:00", or "17:00" on a half day. */
  extendedOpen?: string;
  extendedClose?: string;
}

/** Alpaca writes the extended bounds as "0400"; everything else here is "HH:MM". */
function hhmm(v: unknown): string | undefined {
  return typeof v === 'string' && /^\d{4}$/.test(v) ? `${v.slice(0, 2)}:${v.slice(2)}` : undefined;
}

/**
 * The extended-session bounds for one calendar row, checked against the regular session.
 *
 * Today Alpaca sends session_open "0400" and session_close "2000" ("1700" on a half day).
 * With Nasdaq's 23/5 trading (from 2026-12-06) those fields may change meaning — e.g.
 * session_open "2000"/"2100" for a trade day that starts the evening before, or a close past
 * 20:00. Read literally, pre-market and after-hours would then always look "closed" and every
 * extended-hours order would be refused. So a value is used only when it sits where an
 * extended session can be: open 04:00–09:30, close 16:00–20:00 (a half day's 17:00 included).
 * Otherwise 04:00 / 20:00 is used — 17:00 when the regular close is early — and the night
 * (20:00–04:00) stays closed.
 */
function extendedBounds(row: any, close: string): { extendedOpen: string; extendedClose: string; odd: boolean } {
  const open = hhmm(row.session_open);
  const end = hhmm(row.session_close);
  const openOk = open !== undefined && open >= '04:00' && open <= '09:30';
  const closeOk = end !== undefined && end >= '16:00' && end <= '20:00';
  const fallbackClose = close < '16:00' ? '17:00' : '20:00';
  return {
    extendedOpen: openOk ? open! : '04:00',
    extendedClose: closeOk ? end! : fallbackClose,
    odd: !openOk || !closeOk,
  };
}

/** ET date of the last "calendar hours look different" warning, so it is logged once a day. */
let warnedOn: string | null = null;

/**
 * How far back to ask. Comfortably longer than the longest run of consecutive non-session
 * days the US market produces (a holiday adjoining a weekend), and short enough that the
 * answer stays one small response.
 */
const LOOKBACK_DAYS = 12;

/**
 * Days asked for AHEAD of today, so the night session (which belongs to the next trade day)
 * knows whether tomorrow is a holiday. Past-only readers ignore rows after today.
 */
const LOOKAHEAD_DAYS = 7;

let cached: { etDate: string; sessions: Promise<TradingSession[]> } | null = null;

/** The last calendar answer that arrived, for the sync trading-day lookup. */
let known: { start: string; end: string; dates: Set<string> } | null = null;

/** True/false for a date inside the last fetched range, undefined outside it or before any fetch. */
export function knownTradingDay(date: string): boolean | undefined {
  if (!known || date < known.start || date > known.end) return undefined;
  return known.dates.has(date);
}
setTradingDayLookup(knownTradingDay);

function fetchSessions(todayEt: string): Promise<TradingSession[]> {
  const start = new Date(Date.parse(`${todayEt}T00:00:00Z`) - LOOKBACK_DAYS * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const end = new Date(Date.parse(`${todayEt}T00:00:00Z`) + LOOKAHEAD_DAYS * 86_400_000)
    .toISOString()
    .slice(0, 10);

  return alpacaTrading
    .get<any[]>('/v2/calendar', { params: { start, end } })
    .then((res) => {
      const odd: string[] = [];
      const sessions = (res.data ?? [])
        .filter((d) => typeof d?.date === 'string' && typeof d?.close === 'string')
        .map((d) => {
          const bounds = extendedBounds(d, d.close as string);
          if (bounds.odd) odd.push(`${d.date} ${String(d.session_open)}–${String(d.session_close)}`);
          return { date: d.date as string, close: d.close as string,
            open: typeof d.open === 'string' ? d.open as string : undefined,
            extendedOpen: bounds.extendedOpen, extendedClose: bounds.extendedClose };
        })
        // Alpaca answers in ascending date order; sorting anyway is what lets the scan
        // below take the last element as the newest session rather than assume it.
        .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

      if (sessions.length === 0) {
        throw new Error(`/v2/calendar returned no usable sessions for ${start}..${end}`);
      }
      known = { start, end, dates: new Set(sessions.map(x => x.date)) };
      if (odd.length > 0 && warnedOn !== todayEt) {
        warnedOn = todayEt;
        logger.warn(`[Calendar] Alpaca calendar session hours look different from 04:00–20:00 (got ${odd.slice(-3).join(', ')}); using 04:00–20:00`);
      }
      return sessions;
    });
}

/** Sessions covering the last `LOOKBACK_DAYS`, at most one request per ET date. */
function sessions(now: Date): Promise<TradingSession[]> {
  const todayEt = etNow(now).date;
  if (cached?.etDate === todayEt) return cached.sessions;

  const pending = fetchSessions(todayEt);
  // A rejection must not become the cached answer for the rest of the day. Guarded on
  // identity so a later successful fetch is not evicted by an older failure settling late.
  pending.catch(() => {
    if (cached?.sessions === pending) cached = null;
  });

  cached = { etDate: todayEt, sessions: pending };
  return pending;
}

/**
 * The most recent session whose close has already passed.
 *
 * THROWS when the calendar is unreachable. The caller decides what an unknown calendar
 * means, because the one thing it must not silently mean is "everything is fresh".
 */
export async function lastCompletedSession(now: Date = new Date()): Promise<TradingSession> {
  const list = await sessions(now);
  const { date: todayEt, timeStr } = etNow(now);

  // Both sides are fixed-width and zero-padded ("2026-08-28", "16:00"), so lexical order
  // is chronological order and no date arithmetic is needed to compare them.
  for (let i = list.length - 1; i >= 0; i--) {
    const session = list[i];
    if (session.date < todayEt || (session.date === todayEt && timeStr >= session.close)) {
      return session;
    }
  }

  throw new Error(
    `no session closed on or before ${todayEt} ${timeStr} ET within the last ${LOOKBACK_DAYS} days`,
  );
}

export type VenueSession = 'regular' | 'extended' | 'closed';

/**
 * Which session the venue is in right now, from today's calendar row — so a holiday is closed
 * and the Friday after Thanksgiving ends its extended session at 17:00, not 20:00.
 *
 * THROWS when the calendar is unreachable; an order path must refuse rather than guess.
 */
export async function venueSession(now: Date = new Date()): Promise<VenueSession> {
  const list = await sessions(now);
  const { date: todayEt, timeStr } = etNow(now);
  const today = list.find(s => s.date === todayEt);
  if (!today) return 'closed';
  if (timeStr >= (today.open ?? '09:30') && timeStr < today.close) return 'regular';
  if (today.extendedOpen && today.extendedClose && timeStr >= today.extendedOpen && timeStr < today.extendedClose) return 'extended';
  return 'closed';
}

/**
 * Today's ET close times ("HH:MM") from the same cached calendar request `venueSession` uses —
 * "13:00" / "17:00" on a half day. Empty when today has no row or the calendar is unreachable,
 * so the caller falls back to 16:00 / 20:00; a clock line must not fail the cycle.
 */
export async function todaySessionTimes(now: Date = new Date()): Promise<{ close?: string; extendedClose?: string }> {
  try {
    const list = await sessions(now);
    const today = list.find(s => s.date === etNow(now).date);
    return today ? { close: today.close, extendedClose: today.extendedClose } : {};
  } catch {
    return {};
  }
}

/** Test/probe seam. Drops the cache so a probe can exercise the fetch more than once. */
export function resetCalendarCache(): void {
  cached = null;
  warnedOn = null;
  known = null;
}
