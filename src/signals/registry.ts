/**
 * Which signals exist, and how a family of them becomes one composite.
 *
 * Built-ins are listed here in code. Learned signals come from the learning layer's saved
 * state (`learningLive.active`) and join the trend family, the one the entry gate reads.
 * Weights come from `learningLive.weights`; a signal with no saved weight counts 1, which makes
 * the composite exactly the plain mean it was before the learning layer.
 *
 * Under ephemeral storage (the replay harness, tests) nothing is saved, so only built-ins
 * count and all weights are 1.
 */
import type { Bar } from '../core/types';
import type { Policy } from '../policy/types';
import { readValue } from '../core/storage';
import { Signal, SignalContext, type SignalFamily, type SignalScore } from './signal';
import { TREND_SIGNALS } from './builtin/trend';
import { SandboxedSignal } from './sandboxed';
// Circular with strategy/signals (which imports this file); safe because both only call the
// other's functions at run time, never at load time.
import { weightedComposite } from '../strategy/signals';

/**
 * The mean-reversion family (Z-Score Reversion, Contrarian RSI, Monthly Reversal) was removed
 * in T-128: it measured -0.94 against trend and predicted nothing. Saved weights, learning runs
 * and journal entries may still name those signals; a weight for a name no signal has is simply
 * never read (`signalWeights` looks names up, it does not walk the saved list).
 */
export const BUILT_IN_SIGNALS: readonly Signal[] = [...TREND_SIGNALS];

export interface SavedLearned { id: string; name: string; code: string; idea?: string }
const learnedCache = new Map<string, SandboxedSignal>();

/**
 * An explicit set of weights and learned signals, for callers (the backtest) that must not
 * read whatever the live files hold today. `LEARNING_OFF` is every weight 1, no learned signals.
 */
export interface SignalSetup { weights: Record<string, number>; learned: SavedLearned[] }
export const LEARNING_OFF: SignalSetup = Object.freeze({ weights: {}, learned: [] }) as SignalSetup;

function savedLearned(): SavedLearned[] {
  try { return readValue<{ active?: SavedLearned[] }>('learningLive')?.active ?? []; } catch { return []; /* no storage: none */ }
}
function savedWeights(): Record<string, number> | undefined {
  try {
    // Older data folders kept the weights in their own `learningWeights` value too.
    return readValue<{ weights?: Record<string, number> }>('learningLive')?.weights ?? readValue<Record<string, number>>('learningWeights');
  } catch { return undefined; }
}

/** A copy of what the live engine reads right now (saved weights and promoted signals). */
export function liveSignalSetup(): SignalSetup {
  return { weights: { ...(savedWeights() ?? {}) }, learned: savedLearned().map(s => ({ ...s })) };
}

/** Promoted model-written signals, rebuilt only when their saved code changes. */
export function learnedSignals(saved: readonly SavedLearned[] = savedLearned()): SandboxedSignal[] {
  return saved.map(s => {
    const key = s.id + '\0' + s.code;
    let sig = learnedCache.get(key);
    if (!sig) { sig = new SandboxedSignal(s.id, s.name, s.code, s.idea ?? 'model-written signal'); learnedCache.set(key, sig); }
    return sig;
  });
}

/** Every signal in a family, built-ins first. `learned: false` gives the hand-written ones only. */
export function signalsIn(family: SignalFamily, opts: { learned?: boolean; setup?: SignalSetup } = {}): Signal[] {
  const built = BUILT_IN_SIGNALS.filter(s => s.family === family);
  if (opts.learned === false) return built;
  const learned = opts.setup ? learnedSignals(opts.setup.learned) : learnedSignals();
  return [...built, ...learned.filter(s => s.family === family)];
}

export function findSignal(idOrName: string): Signal | undefined {
  const key = idOrName.toLowerCase();
  return [...BUILT_IN_SIGNALS, ...learnedSignals()].find(s => s.id.toLowerCase() === key || s.name.toLowerCase() === key);
}

/** Score one stock with a list of signals, sharing one context so indicators are computed once. */
export function scoreAll(signals: readonly Signal[], bars: readonly Bar[], policy: Policy): SignalScore[] {
  const ctx = new SignalContext(bars, policy);
  const out: SignalScore[] = [];
  for (const s of signals) { const r = s.evaluate(ctx); if (r) out.push(r); }
  return out;
}

/** Reads the saved weights once and returns a lookup; missing or invalid = 1. */
export function signalWeights(setup?: SignalSetup): (name: string) => number {
  const weights = setup ? setup.weights : savedWeights();
  return name => {
    const w = weights?.[name];
    return typeof w === 'number' && Number.isFinite(w) && w >= 0 ? w : 1;
  };
}

/**
 * Score one family with an explicit setup and return its `weightedComposite` (null when
 * nothing was scored), without reading the live files.
 */
export function compositeWith(family: SignalFamily, bars: readonly Bar[], policy: Policy, setup: SignalSetup): number | null {
  const scores = scoreAll(signalsIn(family, { setup }), bars, policy);
  const weight = signalWeights(setup);
  return weightedComposite(scores.map(s => s.score), scores.map(s => weight(s.name)));
}
