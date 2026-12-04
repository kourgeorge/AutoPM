/**
 * ET (America/New_York) time utilities.
 * Uses Intl.DateTimeFormat so DST transitions are handled correctly.
 */

export interface ETComponents {
  day: number;     // 0=Sun … 6=Sat
  hours: number;   // 0–23
  minutes: number; // 0–59
  timeStr: string; // "HH:MM"
  date: string;    // "YYYY-MM-DD" in ET
}

const DAY_MAP: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

export function etNow(now: Date = new Date()): ETComponents {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);

  const p = Object.fromEntries(parts.map(x => [x.type, x.value]));
  const hours = parseInt(p.hour, 10) % 24; // guard against "24" at midnight
  const minutes = parseInt(p.minute, 10);

  return {
    day: DAY_MAP[p.weekday] ?? 1,
    hours,
    minutes,
    timeStr: `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`,
    date: `${p.year}-${p.month}-${p.day}`,
  };
}

/**
 * Today's trading date in ET.
 *
 * Everything day-scoped — the daily loss baseline, daily dedup — must key off this and
 * never off `toISOString().slice(0, 10)`. UTC rolls over at 19:00 or 20:00 ET, i.e. in the
 * middle of the after-hours session and hours before the next open: a UTC-keyed daily
 * reset re-baselines the loss limit while the same trading day is still running.
 */
export function etDate(now: Date = new Date()): string {
  return etNow(now).date;
}

/**
 * The ET date of a millisecond timestamp, or null when the timestamp is not a finite number.
 *
 * Portfolio equity is stamped at the session's ET close and a daily bar at its ET open, so
 * reading either in UTC rolls some of them onto the neighbouring date.
 */
export function etDateOf(ms: number): string | null {
  return Number.isFinite(ms) ? etNow(new Date(ms)).date : null;
}

export type MarketSession = 'closed' | 'premarket' | 'open' | 'afterhours';

/** Session boundaries in ET minutes after midnight on a weekday (holidays and half days not known here). */
export const PRE_OPEN_MIN = 240;     // 04:00 — premarket starts
export const OPEN_MIN = 570;         // 09:30 — regular session opens
export const CLOSE_MIN = 960;        // 16:00 — regular session closes
export const POST_CLOSE_MIN = 1200;  // 20:00 — after-hours ends

/**
 * Which trading session an instant falls in, from the clock alone.
 *
 * Exists so detectors can tell a dead feed from a closed market. `maxQuoteAgeMs` is a
 * market-hours rule; applied around the clock it turns every overnight into a stale-data
 * storm, one event per watched symbol.
 *
 * Deliberately clock-only, not `broker.marketSession()`: that is a network call per 60s tick,
 * is unknown on failure, and would make `snapshotFrom` async — breaking the replay harness's
 * virtual clock. The cost is holidays and half-days, which this reports as `open`. That bias
 * is the safe one: a false `open` fires a burst of events once and the cooldown absorbs it,
 * while a false `closed` would suppress a real feed outage during live trading.
 */
export function marketSession(now: Date = new Date()): MarketSession {
  const { day, hours, minutes } = etNow(now);
  if (day === 0 || day === 6) return 'closed';

  const etMinutes = hours * 60 + minutes;
  if (etMinutes < PRE_OPEN_MIN) return 'closed';       // before 04:00
  if (etMinutes < OPEN_MIN) return 'premarket';        // 04:00–09:29
  if (etMinutes < CLOSE_MIN) return 'open';            // 09:30–15:59
  if (etMinutes < POST_CLOSE_MIN) return 'afterhours'; // 16:00–19:59
  return 'closed';                            // 20:00 onward
}

/** 21:00 ET — the exchanges' night session starts (Sun–Thu); 20:00–21:00 is the exchange pause. */
export const NIGHT_START_MIN = 1260;

/** Plain sentence for every "closed" text shown during the night session. */
export const NIGHT_SESSION_TEXT = 'Night session (21:00–04:00 ET): the market trades, this app does not.';

/** Answers "is this ET date a trading day?" from the venue calendar; undefined = not known. */
export type TradingDayLookup = (date: string) => boolean | undefined;

let tradingDayLookup: TradingDayLookup | null = null;

/**
 * Seam for `collect/marketCalendar.ts`: it registers a lookup over its last fetched calendar
 * so the clock-only `nightSession` learns holidays without importing the network module.
 */
export function setTradingDayLookup(fn: TradingDayLookup | null): void {
  tradingDayLookup = fn;
}

/**
 * The trade date a night session belongs to, from the clock alone: 21:00–24:00 ET leads into
 * the next calendar day, 00:00–04:00 ET into today. Null outside 21:00–04:00 ET or when that
 * date is a weekend (Fri 20:00 → Sun 21:00 has no night session).
 */
export function nightTradeDate(now: Date = new Date()): string | null {
  const { day, hours, minutes, date } = etNow(now);
  const etMinutes = hours * 60 + minutes;
  let tradeDay: number;
  let tradeDate: string;
  if (etMinutes >= NIGHT_START_MIN) {
    tradeDay = (day + 1) % 7;
    const [y, m, d] = date.split('-').map(Number);
    tradeDate = new Date(Date.UTC(y, m - 1, d + 1, 12)).toISOString().slice(0, 10);
  } else if (etMinutes < PRE_OPEN_MIN) {
    tradeDay = day;
    tradeDate = date;
  } else {
    return null;
  }
  return tradeDay >= 1 && tradeDay <= 5 ? tradeDate : null;
}

/**
 * Whether the exchanges' night session (Sun–Thu 21:00–04:00 ET, 23/5 trading from
 * 2026-12-06) is running. The app does NOT trade it: this is a label flag only, deliberately
 * not a `MarketSession` value — the heartbeat and the API test `!== 'closed'`, and a new value
 * there would make the heartbeat urgent every night.
 *
 * Holidays: no night session leads into a market holiday. `isTradingDay` (default: the
 * calendar lookup registered by marketCalendar) answers that; when it does not know, the
 * clock's weekday rule stands.
 */
export function nightSession(now: Date = new Date(), isTradingDay: TradingDayLookup | null = tradingDayLookup): boolean {
  const date = nightTradeDate(now);
  if (date === null) return false;
  return isTradingDay?.(date) !== false;
}

/**
 * The one market-badge rule, shared by the terminal badge and the web label.
 *
 * `venue` is the broker's session (it knows holidays; `null` = not checked yet or the last
 * check failed) and decides closed vs trading. `clock` is the tick's clock-only guess; it is
 * used only to split extended hours into premarket/afterhours, or on its own when `venue` is
 * `null`. If the two disagree at an edge (the broker says extended, the clock says closed or
 * open — the broker is polled every 3 min), the ET time of `now` picks the side of the day.
 * `null` means neither source knows anything.
 */
export function badgeSession(
  venue: 'regular' | 'extended' | 'closed' | null,
  clock: MarketSession | null | undefined,
  now: Date = new Date(),
): MarketSession | null {
  if (venue === null) return clock ?? null;
  if (venue === 'closed') return 'closed';
  if (venue === 'regular') return 'open';
  if (clock === 'premarket' || clock === 'afterhours') return clock;
  const { hours, minutes } = etNow(now);
  return hours * 60 + minutes < OPEN_MIN ? 'premarket' : 'afterhours';
}

const hhmm = (min: number) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

/** "6h 10m", "45m" — a plain countdown for the trader's status line. */
export function formatCountdown(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m`;
}

export interface NextTradingStart {
  /** ET date of the next 04:00 extended-hours start, "YYYY-MM-DD". */
  date: string;
  /** Short weekday name of that date, e.g. "Tue". */
  weekday: string;
  /** Minutes from `now` until 04:00 ET on `date`. */
  minutesUntil: number;
}

/**
 * When trading next starts, from the clock: 04:00 ET today if it is a weekday before 04:00,
 * else 04:00 ET on the next weekday. The clock does not know holidays; callers say so.
 */
export function nextTradingStart(now: Date = new Date()): NextTradingStart {
  const { day, hours, minutes, date } = etNow(now);
  const beforeStart = hours * 60 + minutes < PRE_OPEN_MIN;
  const days = day >= 1 && day <= 5 && beforeStart ? 0 : day === 5 ? 3 : day === 6 ? 2 : 1;
  const [y, m, d] = date.split('-').map(Number);
  const noon = new Date(Date.UTC(y, m - 1, d + days, 12));
  const next = noon.toISOString().slice(0, 10);
  const weekday = noon.toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
  // 04:00 ET is 09:00 UTC in winter (EST) and 08:00 UTC in summer (EDT).
  let start = Date.UTC(y, m - 1, d + days, 9);
  if (etNow(new Date(start)).hours !== 4) start -= 3_600_000;
  return { date: next, weekday, minutesUntil: Math.round((start - now.getTime()) / 60_000) };
}

/**
 * The closed-market "trading opens" text, shared by the order refusal and the trader's
 * status line so both name the same 04:00 start.
 */
export function nextOpenLabel(now: Date = new Date()): string {
  const { date, weekday } = nextTradingStart(now);
  return `${weekday} ${date} ${hhmm(PRE_OPEN_MIN)} ET (regular hours ${hhmm(OPEN_MIN)} ET; later if that day is a market holiday)`;
}

/** Today's ET close times from the venue calendar, "HH:MM". */
export interface SessionTimes {
  close?: string;
  extendedClose?: string;
  /** Whether the night session runs now; defaults to `nightSession(now)`. */
  night?: boolean;
}

function toMinutes(v: string | undefined): number | undefined {
  const m = typeof v === 'string' ? /^(\d{2}):(\d{2})$/.exec(v) : null;
  return m ? Number(m[1]) * 60 + Number(m[2]) : undefined;
}

export interface MarketCountdown {
  minutesUntilChange: number | null;
  changeLabel: string;
  /** One plain sentence for the trader, e.g. "Extended hours open Tue 2026-11-24 04:00 ET (in 2h 0m); regular open 09:30 ET." */
  countdownText: string;
}

/**
 * What the market clock counts down to. `session` is the broker's answer (it knows holidays);
 * the times come from the clock. Closed → the next 04:00 start plus the 09:30 regular open
 * (in the night session it says the market trades but this app does not, resuming 04:00);
 * premarket → the 09:30 regular open; after-hours → the 20:00 close of trading;
 * regular → the 16:00 close. `times` carries today's calendar close times (a half day closes
 * 13:00 / 17:00 ET); a missing time falls back to 16:00 / 20:00.
 */
export function marketCountdown(
  session: 'regular' | 'extended' | 'closed',
  now: Date = new Date(),
  times: SessionTimes = {},
): MarketCountdown {
  const { hours, minutes } = etNow(now);
  const etMinutes = hours * 60 + minutes;
  const closeMin = toMinutes(times.close) ?? CLOSE_MIN;
  const postCloseMin = toMinutes(times.extendedClose) ?? POST_CLOSE_MIN;
  if (session === 'regular') {
    const left = closeMin - etMinutes;
    return { minutesUntilChange: left, changeLabel: 'market close', countdownText: `Regular close ${hhmm(closeMin)} ET (in ${formatCountdown(left)}); extended hours run to ${hhmm(postCloseMin)} ET.` };
  }
  if (session === 'extended') {
    if (etMinutes < OPEN_MIN) {
      const left = OPEN_MIN - etMinutes;
      return { minutesUntilChange: left, changeLabel: 'regular open', countdownText: `Premarket; regular open ${hhmm(OPEN_MIN)} ET (in ${formatCountdown(left)}).` };
    }
    const left = Math.max(0, postCloseMin - etMinutes);
    return { minutesUntilChange: left, changeLabel: 'close of trading', countdownText: `After-hours; trading closes ${hhmm(postCloseMin)} ET (in ${formatCountdown(left)}).` };
  }
  const next = nextTradingStart(now);
  const holiday = '; later if that day is a market holiday';
  if (times.night ?? nightSession(now)) {
    return {
      minutesUntilChange: next.minutesUntil,
      changeLabel: `app trading resumes ${next.weekday} ${next.date} ${hhmm(PRE_OPEN_MIN)} ET (regular open ${hhmm(OPEN_MIN)} ET${holiday})`,
      countdownText: `${NIGHT_SESSION_TEXT} App trading resumes ${next.weekday} ${next.date} ${hhmm(PRE_OPEN_MIN)} ET (in ${formatCountdown(next.minutesUntil)}); regular open ${hhmm(OPEN_MIN)} ET${holiday}.`,
    };
  }
  return {
    minutesUntilChange: next.minutesUntil,
    changeLabel: `extended hours open ${next.weekday} ${next.date} ${hhmm(PRE_OPEN_MIN)} ET (regular open ${hhmm(OPEN_MIN)} ET${holiday})`,
    countdownText: `Extended hours open ${next.weekday} ${next.date} ${hhmm(PRE_OPEN_MIN)} ET (in ${formatCountdown(next.minutesUntil)}); regular open ${hhmm(OPEN_MIN)} ET${holiday}.`,
  };
}
