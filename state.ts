// Per-session state and loop decisions for the loop-nudge plugin.
import {
  assignClusterId, canonicalize, detectLoop, isExempt, isMutatingTool, isStagnant,
  resultFingerprint,
} from "./detect.ts";
import type { CallRecord, LoopOptions } from "./detect.ts";

export interface PendingCall {
  tool: string;
  signature: string;
  normalized: string;
  clusterId: number;
  time: number;
  mutationEpoch: number;
}

export interface SessionState {
  calls: CallRecord[];
  pending: Map<string, PendingCall>;
  mutationEpoch: number;
  nudgeCount: number;
  blockCount: number;
  compactCount: number;
  lastInterventionEpoch: number;
  nextClusterId: number;
}

export interface LoopState {
  sessions: Map<string, SessionState>;
}

export function createLoopState(): LoopState {
  return { sessions: new Map() };
}

export function getSession(state: LoopState, sessionID: string, opts: LoopOptions): SessionState {
  const existing = state.sessions.get(sessionID);
  if (existing) {
    state.sessions.delete(sessionID);
    state.sessions.set(sessionID, existing);
    return existing;
  }
  while (state.sessions.size >= opts.maxTrackedSessions) {
    const oldest = state.sessions.keys().next().value;
    if (oldest === undefined) break;
    state.sessions.delete(oldest);
  }
  const fresh: SessionState = {
    calls: [], pending: new Map(), mutationEpoch: 0, nudgeCount: 0, blockCount: 0,
    compactCount: 0,
    lastInterventionEpoch: 0, nextClusterId: 1,
  };
  state.sessions.set(sessionID, fresh);
  return fresh;
}

export interface ToolBeforeEventLike {
  tool: string;
  sessionID: string;
  agent?: string;
  messageID?: string;
  id: string;
  input: unknown;
}

export interface Decision {
  action: "allow" | "nudge" | "block" | "compact" | "interrupt";
  period?: number;
  message: string;
}

export function evaluateBefore(
  state: LoopState, event: ToolBeforeEventLike, opts: LoopOptions, now?: number,
): Decision {
  const nowMs = now ?? Date.now();
  const s = getSession(state, event.sessionID, opts);
  const { normalized, signature } = canonicalize(event.tool, event.input);
  if (isExempt(event.tool, normalized, opts)) {
    s.pending.set(event.id, {
      tool: event.tool, signature, normalized, clusterId: 0, time: nowMs,
      mutationEpoch: s.mutationEpoch,
    });
    return { action: "allow", message: "" };
  }

  const clusterId = assignClusterId(signature, s.calls, s.nextClusterId, opts);
  if (clusterId === s.nextClusterId) s.nextClusterId++;
  const ids = [...s.calls.map((c) => c.clusterId), clusterId];
  const match = detectLoop(ids, opts.repeatCount, opts.maxPeriod);
  const pending: PendingCall = {
    tool: event.tool, signature, normalized, clusterId, time: nowMs, mutationEpoch: s.mutationEpoch,
  };
  if (!match) {
    s.pending.set(event.id, pending);
    return { action: "allow", message: "" };
  }

  if (opts.requireStagnantOutput) {
    const window = s.calls.slice(Math.max(0, s.calls.length - match.period * opts.repeatCount));
    if (new Set(window.map((c) => c.mutationEpoch)).size > 1) {
      s.pending.set(event.id, pending);
      return { action: "allow", message: "" };
    }
    const groups = new Map<number, CallRecord[]>();
    for (const call of window) {
      const bucket = groups.get(call.clusterId);
      if (bucket) bucket.push(call);
      else groups.set(call.clusterId, [call]);
    }
    let changed = false;
    for (const group of groups.values()) {
      const firstHash = group[0].resultHash;
      for (const call of group.slice(1)) {
        if (call.resultHash !== undefined && !isStagnant(firstHash, [call.resultHash], opts)) {
          changed = true;
          break;
        }
      }
      if (changed) break;
    }
    if (changed) {
      s.pending.set(event.id, pending);
      return { action: "allow", message: "" };
    }
  }

  if (s.lastInterventionEpoch !== s.mutationEpoch) {
    s.nudgeCount = 0;
    s.blockCount = 0;
    s.compactCount = 0;
  }

  let action: Decision["action"];
  if (opts.mode === "advisory") {
    action = "nudge";
  } else if (opts.mode === "block") {
    action = s.blockCount >= opts.maxBlocksPerTurn
      ? (s.compactCount < opts.compactAfterBlocks ? "compact" : "interrupt")
      : "block";
  } else {
    // nudge-then-block: first intervention in this turn nudges.
    action = s.nudgeCount + s.blockCount === 0
      ? "nudge"
      : s.blockCount >= opts.maxBlocksPerTurn
        ? (s.compactCount < opts.compactAfterBlocks ? "compact" : "interrupt")
        : "block";
  }

  let message: string;
  if (action === "nudge") {
    s.nudgeCount++;
    message =
      `Loop nudge: you repeated a ${match.period}-step command cycle ` +
      `${opts.repeatCount} times without progress (${normalized}). Use the results you ` +
      `already have, change approach, or report to the user.`;
  } else if (action === "block") {
    s.blockCount++;
    message =
      `Loop guard: repeated ${match.period}-step command cycle detected without progress ` +
      `(${normalized}). Stop repeating and take a different step or report to the user.`;
  } else if (action === "compact") {
    s.compactCount++;
    message =
      "Loop guard: repeated command cycle detected; compacting session " +
      "context to break the loop.";
  } else {
    s.blockCount++;
    message =
      "Loop guard: repeated command cycle ignored; stopping this turn to prevent wasted work.";
  }

  s.lastInterventionEpoch = s.mutationEpoch;

  if (action === "nudge" || action === "compact") s.pending.set(event.id, pending);
  return { action, period: match.period, message };
}

export interface ToolAfterEventLike {
  tool: string;
  sessionID: string;
  id: string;
  status: "completed" | "error";
  result?: unknown;
  error?: { message?: string };
}

export function recordAfter(state: LoopState, event: ToolAfterEventLike, opts: LoopOptions): void {
  const s = state.sessions.get(event.sessionID);
  if (!s) return;
  const p = s.pending.get(event.id);
  if (!p) return;
  s.pending.delete(event.id);
  if (isExempt(p.tool, p.normalized, opts)) {
    if (event.status === "completed" && isMutatingTool(event.tool)) {
      s.mutationEpoch++;
      s.calls.length = 0;
    }
    return;
  }

  const fingerprint = event.status === "completed"
    ? resultFingerprint(event.result)
    : resultFingerprint(event.error?.message ?? "error");
  if (event.status === "completed" && isMutatingTool(event.tool)) {
    s.mutationEpoch++;
    s.calls.length = 0;
  }

  s.calls.push({
    tool: p.tool, signature: p.signature, normalized: p.normalized, clusterId: p.clusterId,
    resultHash: fingerprint, status: event.status, callID: event.id, time: p.time,
    mutationEpoch: event.status === "completed" && isMutatingTool(event.tool)
      ? s.mutationEpoch
      : p.mutationEpoch,
  });

  const keep = Math.max(opts.historyWindow, opts.maxPeriod * opts.repeatCount + 8);
  if (s.calls.length > keep) s.calls.splice(0, s.calls.length - keep);
}

export function resetTurn(state: LoopState, sessionID: string): void {
  state.sessions.delete(sessionID);
}

export function forgetSession(state: LoopState, sessionID: string): void {
  state.sessions.delete(sessionID);
}

/** Pure V2-event dispatcher for loop-nudge's subscription loop in index.ts. */
export interface EnqueuedEventLike {
  type: string;
  data?: { sessionID?: unknown; inboxID?: unknown; item?: { type?: unknown } };
}

export function handleSessionEvent(
  state: LoopState,
  event: EnqueuedEventLike,
): "reset" | "forget" | null {
  if (!event.data || typeof event.data.sessionID !== "string") return null;
  const sid = event.data.sessionID as string;
  if (event.type === "session.inbox.enqueued") {
    const itemType = event.data.item?.type;
    if (itemType === undefined) return null; // envelope missing → ignore silently
    if (itemType === "user") {
      resetTurn(state, sid);
      return "reset";
    }
    return null;
  }
  if (event.type === "session.deleted") forgetSession(state, sid);
  return event.type === "session.deleted" ? "forget" : null;
}
