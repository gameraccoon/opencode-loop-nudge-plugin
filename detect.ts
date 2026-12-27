// Pure detection core for the loop-nudge plugin. No imports, erasable TS only.

export interface LoopOptions {
  mode: "advisory" | "nudge-then-block" | "block";
  repeatCount: number;
  maxPeriod: number;
  maxEditDistance: number;
  similarityThreshold: number;
  requireStagnantOutput: boolean;
  maxBlocksPerTurn: number;
  compactAfterBlocks: number;
  historyWindow: number;
  maxTrackedSessions: number;
  exemptTools: string[];
  exemptCommands: string[];
}

export const DEFAULT_OPTIONS: LoopOptions = {
  mode: "nudge-then-block",
  repeatCount: 3,
  maxPeriod: 4,
  maxEditDistance: 4,
  similarityThreshold: 0.9,
  requireStagnantOutput: true,
  maxBlocksPerTurn: 3,
  compactAfterBlocks: 1,
  historyWindow: 24,
  maxTrackedSessions: 200,
  exemptTools: ["skill"],
  exemptCommands: ["sleep *", "watch *", "*install*", "*bootstrap*"],
};

const MODES: readonly string[] = ["advisory", "nudge-then-block", "block"];

const MAX_FUZZY_LEN = 4096;

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(max, Math.max(min, n));
}

function clampFloat(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.min(max, Math.max(min, n));
}

function asStringArray(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) return [...fallback];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string") out.push(item);
  }
  return out;
}

export function resolveOptions(raw: unknown): LoopOptions {
  const src: Record<string, unknown> =
    raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const mode = MODES.includes(src.mode as string)
    ? (src.mode as LoopOptions["mode"])
    : DEFAULT_OPTIONS.mode;
  return {
    mode,
    repeatCount: clampInt(src.repeatCount, DEFAULT_OPTIONS.repeatCount, 2, 64),
    maxPeriod: clampInt(src.maxPeriod, DEFAULT_OPTIONS.maxPeriod, 1, 64),
    maxEditDistance: clampInt(src.maxEditDistance, DEFAULT_OPTIONS.maxEditDistance, 0, 1024),
    similarityThreshold: clampFloat(
      src.similarityThreshold,
      DEFAULT_OPTIONS.similarityThreshold,
      0,
      1,
    ),
    requireStagnantOutput:
      typeof src.requireStagnantOutput === "boolean"
        ? src.requireStagnantOutput
        : DEFAULT_OPTIONS.requireStagnantOutput,
    maxBlocksPerTurn: clampInt(src.maxBlocksPerTurn, DEFAULT_OPTIONS.maxBlocksPerTurn, 1, 64),
    compactAfterBlocks: clampInt(src.compactAfterBlocks, DEFAULT_OPTIONS.compactAfterBlocks, 1, 64),
    historyWindow: clampInt(src.historyWindow, DEFAULT_OPTIONS.historyWindow, 1, 4096),
    maxTrackedSessions: clampInt(
      src.maxTrackedSessions,
      DEFAULT_OPTIONS.maxTrackedSessions,
      1,
      100000,
    ),
    exemptTools: asStringArray(src.exemptTools, DEFAULT_OPTIONS.exemptTools),
    exemptCommands: asStringArray(src.exemptCommands, DEFAULT_OPTIONS.exemptCommands),
  };
}

export interface CallRecord {
  tool: string;
  signature: string;
  normalized: string;
  clusterId: number;
  resultHash: string | undefined;
  status: "completed" | "error";
  callID: string | undefined;
  time: number;
  mutationEpoch: number;
}

const NARRATIVE_KEYS = new Set(["description", "title", "reason", "timeout"]);

function sortKeysDeep(value: unknown): unknown {
  const seen = new Set<unknown>();
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) {
      if (seen.has(v)) return "[circular]";
      seen.add(v);
      const out = v.map(walk);
      seen.delete(v);
      return out;
    }
    if (v !== null && typeof v === "object") {
      if (seen.has(v)) return "[circular]";
      seen.add(v);
      const src = v as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(src).sort()) {
        if (NARRATIVE_KEYS.has(key)) continue;
        out[key] = walk(src[key]);
      }
      seen.delete(v);
      return out;
    }
    return v;
  };
  return walk(value);
}

function stableStringify(value: unknown): string {
  const seen = new Set<unknown>();
  const walk = (v: unknown): string => {
    if (v === null) return "null";
    if (typeof v === "number") return Number.isFinite(v) ? String(v) : "null";
    if (typeof v === "boolean") return v ? "true" : "false";
    if (typeof v === "string") return JSON.stringify(v);
    if (typeof v === "object") {
      if (seen.has(v)) return "\"[circular]\"";
      seen.add(v);
      if (Array.isArray(v)) {
        const parts: string[] = [];
        for (const item of v) parts.push(walk(item));
        seen.delete(v);
        return "[" + parts.join(",") + "]";
      }
      const src = v as Record<string, unknown>;
      const keys = Object.keys(src).sort();
      const parts: string[] = [];
      for (const key of keys) parts.push(JSON.stringify(key) + ":" + walk(src[key]));
      seen.delete(v);
      return "{" + parts.join(",") + "}";
    }
    return "null";
  };
  return walk(sortKeysDeep(value));
}

function normalizeText(text: string): string {
  let out = text.replace(/(^|[\s="'])~(?=\/|$|\s)/g, "$1<HOME>");
  out = out.replace(/\$HOME(?=[\/"'\s]|$)/g, "<HOME>");
  out = out.replace(/\s+/g, " ").trim();
  return out;
}

function fieldText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined || value === null) return "";
  return String(value);
}

export function canonicalize(
  tool: string,
  input: unknown,
): { normalized: string; signature: string } {
  const rec =
    input !== null && typeof input === "object" ? (input as Record<string, unknown>) : undefined;
  let normalized: string;
  if (tool === "shell") {
    normalized = normalizeText(fieldText(rec?.command));
  } else if (tool === "grep") {
    const pattern = fieldText(rec?.pattern);
    const flags: string[] = [];
    if (rec) {
      for (const key of Object.keys(rec).sort()) {
        if (key === "pattern" || key === "path") continue;
        const v = rec[key];
        if (typeof v === "boolean") flags.push(key + "=" + (v ? "true" : "false"));
        else if (typeof v === "string") flags.push(key + "=" + v);
      }
    }
    normalized = normalizeText(pattern + (flags.length ? " " + flags.join(" ") : ""));
  } else if (tool === "read") {
    normalized = normalizeText(fieldText(rec?.path));
  } else {
    normalized = normalizeText(stableStringify(input));
  }
  return { normalized, signature: normalized };
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  let prevRow: number[] = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prevRow[j] = j;
  for (let i = 1; i <= a.length; i++) {
    const ca = a.charCodeAt(i - 1);
    const curRow: number[] = new Array(b.length + 1);
    curRow[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curRow[j] = Math.min(prevRow[j] + 1, curRow[j - 1] + 1, prevRow[j - 1] + cost);
    }
    prevRow = curRow;
  }
  return prevRow[b.length];
}

export function nearEqual(
  a: string,
  b: string,
  opts: Pick<LoopOptions, "maxEditDistance" | "similarityThreshold">,
): boolean {
  if (a === b) return true;
  if (a.length > MAX_FUZZY_LEN || b.length > MAX_FUZZY_LEN) return false;
  const lenDiff = Math.abs(a.length - b.length);
  const maxLen = Math.max(a.length, b.length, 1);
  if (lenDiff > opts.maxEditDistance && 1 - lenDiff / maxLen < opts.similarityThreshold) {
    return false;
  }
  const dist = levenshtein(a, b);
  const similarity = 1 - dist / maxLen;
  return dist <= opts.maxEditDistance || similarity >= opts.similarityThreshold;
}

export function assignClusterId(
  signature: string,
  recent: readonly CallRecord[],
  nextClusterId: number,
  opts: Pick<LoopOptions, "maxEditDistance" | "similarityThreshold">,
): number {
  for (let i = recent.length - 1; i >= 0; i--) {
    if (nearEqual(signature, recent[i].signature, opts)) return recent[i].clusterId;
  }
  return nextClusterId;
}

/**
 * Like assignClusterId, but also scans the in-flight (pending) calls of the
 * current batch so concurrent calls in the same batch don't collapse into
 * stale clusters left over from the previous batch. `recent` (completed) is
 * checked first, then `pendingSigs` (newest-first within each list).
 */
export function assignClusterIdWithPending(
  signature: string,
  recent: readonly CallRecord[],
  pendingSigs: readonly { signature: string; clusterId: number }[],
  recentSigs: readonly { signature: string; clusterId: number }[] = [],
  nextClusterId: number,
  opts: Pick<LoopOptions, "maxEditDistance" | "similarityThreshold">,
): number {
  for (let i = recent.length - 1; i >= 0; i--) {
    if (nearEqual(signature, recent[i].signature, opts)) return recent[i].clusterId;
  }
  for (let i = pendingSigs.length - 1; i >= 0; i--) {
    if (nearEqual(signature, pendingSigs[i].signature, opts)) return pendingSigs[i].clusterId;
  }
  for (let i = recentSigs.length - 1; i >= 0; i--) {
    if (nearEqual(signature, recentSigs[i].signature, opts)) return recentSigs[i].clusterId;
  }
  return nextClusterId;
}

export interface LoopMatch {
  period: number;
  pattern: string[];
}

export interface StepRecord {
  messageID: string;
  clusterIds: number[];
}

function stepKey(clusterIds: readonly number[]): string {
  return [...clusterIds].sort((a, b) => a - b).join(",");
}

export function detectStepLoop(
  steps: readonly StepRecord[],
  repeatCount: number,
  maxPeriod: number,
): LoopMatch | undefined {
  if (steps.length < repeatCount) return undefined;
  const keys = steps.map((step) => stepKey(step.clusterIds));
  for (let p = 1; p <= maxPeriod; p++) {
    if (keys.length < p * repeatCount) continue;
    const start = keys.length - p * repeatCount;
    let ok = true;
    for (let i = 0; i < p && ok; i++) {
      const first = keys[start + i];
      for (let r = 1; r < repeatCount; r++) {
        if (keys[start + r * p + i] !== first) {
          ok = false;
          break;
        }
      }
    }
    if (!ok) continue;
    if (p >= 2) {
      const distinct = new Set(keys.slice(start, start + p)).size;
      if (distinct < 2) continue;
    }
    return { period: p, pattern: keys.slice(start, start + p) };
  }
  return undefined;
}

export function detectLoop(
  ids: readonly number[],
  repeatCount: number,
  maxPeriod: number,
): LoopMatch | undefined {
  for (let p = 1; p <= maxPeriod; p++) {
    if (ids.length < p * repeatCount) continue;
    const start = ids.length - p * repeatCount;
    let ok = true;
    for (let i = 0; i < p && ok; i++) {
      const first = ids[start + i];
      for (let r = 1; r < repeatCount; r++) {
        if (ids[start + r * p + i] !== first) {
          ok = false;
          break;
        }
      }
    }
    if (!ok) continue;
    if (p >= 2) {
      const distinct = new Set(ids.slice(start, start + p)).size;
      if (distinct < 2) continue;
    }
    return { period: p, pattern: ids.slice(start, start + p) };
  }
  return undefined;
}

export function resultFingerprint(result: unknown): string {
  let text: string;
  if (
    result !== null &&
    typeof result === "object" &&
    Array.isArray((result as Record<string, unknown>).content)
  ) {
    const parts: string[] = [];
    for (const item of (result as Record<string, unknown>).content as unknown[]) {
      if (
        item !== null &&
        typeof item === "object" &&
        (item as Record<string, unknown>).type === "text" &&
        typeof (item as Record<string, unknown>).text === "string"
      ) {
        parts.push((item as Record<string, unknown>).text as string);
      }
    }
    text = parts.join("\n");
  } else if (typeof result === "string") {
    text = result;
  } else {
    text = stableStringify(result);
  }
  text = text
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?/g, "<TS>")
    .replace(/0x[0-9a-fA-F]+/g, "<ADDR>")
    .replace(/\d+(?:\.\d+)?(?:ms|s|m)\b/g, "<DUR>")
    .replace(/\s+/g, " ")
    .trim();
  if (text.length > 8000) text = text.slice(0, 8000).trim();
  return text;
}

export function isStagnant(
  currentHash: string | undefined,
  priorHashes: readonly (string | undefined)[],
  opts?: Pick<LoopOptions, "maxEditDistance" | "similarityThreshold">,
): boolean {
  if (currentHash === undefined || priorHashes.length === 0) return false;
  const recent = priorHashes.slice(-6);
  const cfg = opts ?? { maxEditDistance: 4, similarityThreshold: 0.9 };
  for (const prior of recent) {
    if (prior === undefined) continue;
    if (prior === currentHash) return true;
    if (nearEqual(prior, currentHash, cfg)) return true;
  }
  return false;
}

function globToRegex(glob: string): RegExp {
  let pattern = "";
  for (const ch of glob) {
    if (ch === "*") pattern += "[\\s\\S]*";
    else if ("\\^$.|?+()[]{}".includes(ch)) pattern += "\\" + ch;
    else pattern += ch;
  }
  return new RegExp("^" + pattern + "$", "i");
}

export function isExempt(
  tool: string,
  normalized: string,
  opts: Pick<LoopOptions, "exemptTools" | "exemptCommands">,
): boolean {
  for (const t of opts.exemptTools) {
    if (t.toLowerCase() === tool.toLowerCase()) return true;
  }
  if (tool.toLowerCase() !== "shell") return false;
  for (const glob of opts.exemptCommands) {
    if (globToRegex(glob).test(normalized)) return true;
  }
  return false;
}

const MUTATING_TOOLS = new Set(["edit", "write", "patch", "apply_patch"]);

export function isMutatingTool(tool: string): boolean {
  return MUTATING_TOOLS.has(tool.toLowerCase());
}