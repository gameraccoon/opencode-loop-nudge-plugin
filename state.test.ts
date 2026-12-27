import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createLoopState, evaluateBefore, handleSessionEvent, recordAfter, resetTurn } from "./state.ts";
import { DEFAULT_OPTIONS, resolveOptions } from "./detect.ts";

function step(state: any, opts: any, sid: string, id: string, tool: string, input: unknown, result = "ok") {
  const d = evaluateBefore(state, { tool, sessionID: sid, id, input }, opts);
  if (d.action === "allow" || d.action === "nudge" || d.action === "compact") {
    recordAfter(state, { tool, sessionID: sid, id, status: "completed", result }, opts);
  }
  return d.action;
}

describe("period-1 loop and escalation", () => {
  it("nudges then blocks then interrupts", () => {
    const state = createLoopState();
    const opts = DEFAULT_OPTIONS;
    const input = { command: "grep foo *.ts" };
    const first = Array.from({ length: 3 }, (_, i) =>
      step(state, opts, "p1", `a${i}`, "shell", input, "hit"));
    assert.deepEqual(first, ["allow", "allow", "nudge"]);
    const rest = Array.from({ length: 4 }, (_, i) =>
      step(state, opts, "p1", `b${i}`, "shell", input, "hit"));
    assert.deepEqual(rest, ["block", "block", "block", "compact"]);
  });
});

describe("batch-aware detection (steps by messageID)", () => {
  it("3-call batch repeated 4x nudges once then blocks, not per call", () => {
    const state = createLoopState();
    const opts = DEFAULT_OPTIONS;
    const sid = "batch1";
    const calls = [
      { pattern: "foo", path: "/a" },
      { pattern: "bar", path: "/b" },
      { pattern: "baz", path: "/c" },
    ];
    const result = { content: [{ type: "text", text: "No matches found" }] };
    const actions: string[] = [];
    for (let round = 0; round < 4; round++) {
      const messageID = `m${round}`;
      for (let i = 0; i < calls.length; i++) {
        const id = `r${round}c${i}`;
        const d = evaluateBefore(state, { tool: "grep", sessionID: sid, messageID, id, input: calls[i] }, opts);
        actions.push(d.action);
        recordAfter(state, { tool: "grep", sessionID: sid, id, status: "completed", result }, opts);
      }
    }
    // 4 rounds x 3 calls: the 3rd round's first call nudges (once for the whole
    // batch), the 4th round's first call blocks. The other calls of each batch
    // are allowed because the step was already decided.
    assert.deepEqual(actions, [
      "allow", "allow", "allow",
      "allow", "allow", "allow",
      "nudge", "allow", "allow",
      "block", "allow", "allow",
    ]);
  });
});

describe("near-identical commands", () => {
  it("clusters line-number variants", () => {
    const state = createLoopState();
    const opts = DEFAULT_OPTIONS;
    const actions = ["grep asdf:10", "grep asdf:20", "grep asdf:30"].map((cmd, i) =>
      step(state, opts, "c1", `n${i}`, "shell", { command: cmd }, "hit"));
    assert.equal(actions[2], "nudge");
  });
});

describe("alternating cycles", () => {
  it("detects period-2 cycle", () => {
    const state = createLoopState();
    const opts = resolveOptions({ maxEditDistance: 0, similarityThreshold: 1 });
    const cmds = ["A", "B", "A", "B", "A", "B"];
    const actions = cmds.map((c, i) =>
      step(state, opts, "c1", `x${i}`, "shell", { command: c }, `r-${c}`));
    assert.equal(actions[5], "nudge");
  });

  it("detects period-3 cycle", () => {
    const state = createLoopState();
    const opts = resolveOptions({ maxEditDistance: 0, similarityThreshold: 1 });
    const cmds = ["A", "B", "C"].flatMap(() => ["A", "B", "C"]);
    const actions = cmds.map((c, i) =>
      step(state, opts, "c1", `y${i}`, "shell", { command: c }, `r-${c}`));
    assert.equal(actions[8], "nudge");
  });

  it("detects period-4 cycle", () => {
    const state = createLoopState();
    const opts = resolveOptions({ maxEditDistance: 0, similarityThreshold: 1 });
    const cmds = ["A", "B", "C", "D"].flatMap(() => ["A", "B", "C", "D"]);
    const actions = cmds.map((c, i) =>
      step(state, opts, "c1", `z${i}`, "shell", { command: c }, `r-${c}`));
    assert.equal(actions[11], "nudge");
  });
});

describe("progress gate", () => {
  it("different results keep allowing", () => {
    const state = createLoopState();
    const opts = resolveOptions({ maxEditDistance: 0, similarityThreshold: 1 });
    const actions = Array.from({ length: 4 }, (_, i) =>
      step(state, opts, "g1", `p${i}`, "shell", { command: "grep foo" }, `out${i}`));
    assert.deepEqual(actions, ["allow", "allow", "allow", "allow"]);
  });

  it("mutation resets stagnation", () => {
    const state = createLoopState();
    const opts = DEFAULT_OPTIONS;
    const grep = { command: "grep foo" };
    const actions = [
      ...Array.from({ length: 2 }, (_, i) => step(state, opts, "g1", `m${i}`, "shell", grep, "hit")),
      step(state, opts, "g1", "m2", "edit", { path: "a.ts" }, "ok"),
      ...Array.from({ length: 2 }, (_, i) => step(state, opts, "g1", `n${i}`, "shell", grep, "hit")),
    ];
    assert.ok(!actions.includes("nudge") && !actions.includes("block"));
    assert.equal(step(state, opts, "g1", "n2", "shell", grep, "hit"), "nudge");
  });
});

describe("concurrent calls across a mutation", () => {
  it("in-flight call spanning a mutation keeps its old epoch", () => {
    const state = createLoopState();
    const opts = DEFAULT_OPTIONS;
    const sid = "ep1";
    const input = { command: "grep foo" };
    // Start a shell call at epoch 0, leaving it pending.
    assert.equal(evaluateBefore(state, { tool: "shell", sessionID: sid, id: "a0", input }, opts).action, "allow");
    // An edit completes and bumps the epoch to 1.
    assert.equal(step(state, opts, sid, "e0", "edit", { path: "a.ts" }, "ok"), "allow");
    // The earlier shell call completes after the mutation but keeps epoch 0.
    recordAfter(state, { tool: "shell", sessionID: sid, id: "a0", status: "completed", result: "hit" }, opts);
    // Two more identical shell calls at epoch 1.
    assert.equal(step(state, opts, sid, "n0", "shell", input, "hit"), "allow");
    assert.equal(step(state, opts, sid, "n1", "shell", input, "hit"), "allow");
    // Mixed epochs in the 3-call window suppress the loop detection.
    assert.equal(
      evaluateBefore(state, { tool: "shell", sessionID: sid, id: "n2", input }, opts).action,
      "allow",
    );
  });
});

describe("modes and exemptions", () => {
  it("advisory never blocks", () => {
    const state = createLoopState();
    const opts = resolveOptions({ mode: "advisory" });
    const actions = Array.from({ length: 5 }, (_, i) =>
      step(state, opts, "m1", `a${i}`, "shell", { command: "grep foo" }, "hit"));
    assert.ok(!actions.includes("block"));
    assert.ok(actions.includes("nudge"));
  });

  it("block mode blocks on detection", () => {
    const state = createLoopState();
    const opts = resolveOptions({ mode: "block" });
    const actions = Array.from({ length: 3 }, (_, i) =>
      step(state, opts, "m1", `b${i}`, "shell", { command: "grep foo" }, "hit"));
    assert.equal(actions[2], "block");
  });

  it("exempt commands always allow", () => {
    const state = createLoopState();
    const opts = DEFAULT_OPTIONS;
    const actions = Array.from({ length: 4 }, (_, i) =>
      step(state, opts, "m1", `s${i}`, "shell", { command: "sleep 5" }, "hit"));
    assert.deepEqual(actions, ["allow", "allow", "allow", "allow"]);
  });

  it("exempt commands are not recorded in call history", () => {
    const state = createLoopState();
    const opts = DEFAULT_OPTIONS;
    const actions = Array.from({ length: 5 }, (_, i) =>
      step(state, opts, "ex1", `s${i}`, "shell", { command: "sleep 5" }, "ok"));
    assert.deepEqual(actions, ["allow", "allow", "allow", "allow", "allow"]);
    assert.equal(state.sessions.get("ex1")!.calls.length, 0);
  });

  it("exempt mutating tool still resets progress and the ladder", () => {
    const state = createLoopState();
    const opts = resolveOptions({ exemptTools: ["skill", "edit"] });
    const sid = "ex2";
    const input = { command: "grep foo" };
    const first = Array.from({ length: 3 }, (_, i) =>
      step(state, opts, sid, `a${i}`, "shell", input, "hit"));
    assert.deepEqual(first, ["allow", "allow", "nudge"]);
    // The exempt edit is not recorded, but it still bumps the epoch and clears calls.
    assert.equal(step(state, opts, sid, "e0", "edit",
      { path: "a.ts", oldString: "x", newString: "y" }, "ok"), "allow");
    assert.equal(state.sessions.get(sid)!.mutationEpoch, 1);
    assert.equal(state.sessions.get(sid)!.calls.length, 0);
    const second = Array.from({ length: 3 }, (_, i) =>
      step(state, opts, sid, `b${i}`, "shell", input, "hit"));
    assert.deepEqual(second, ["allow", "allow", "nudge"]);
  });
});

describe("session isolation and reset", () => {
  it("sessions are isolated and resetTurn clears one", () => {
    const state = createLoopState();
    const opts = DEFAULT_OPTIONS;
    const input = { command: "grep foo" };
    const child = Array.from({ length: 3 }, (_, i) =>
      step(state, opts, "child", `c${i}`, "shell", input, "hit"));
    assert.equal(child[2], "nudge");
    assert.equal(step(state, opts, "parent", "p0", "shell", input, "hit"), "allow");
    resetTurn(state, "child");
    assert.equal(step(state, opts, "child", "c9", "shell", input, "hit"), "allow");
  });
});

function seedCounts(state: any, sid: string): void {
  step(state, DEFAULT_OPTIONS, sid, "seed_a", "shell", { command: "grep foo" }, "hit");
  step(state, DEFAULT_OPTIONS, sid, "seed_b", "shell", { command: "grep foo" }, "hit");
}

describe("V2 event dispatch", () => {
  it("user enqueue under data.item resets the session entry", () => {
    const state = createLoopState();
    seedCounts(state, "ses_r");
    assert.ok(state.sessions.has("ses_r"));
    const result = handleSessionEvent(state, {
      type: "session.inbox.enqueued",
      data: { sessionID: "ses_r", inboxID: "msg_1", item: { type: "user" } },
    });
    assert.equal(result, "reset");
    // resetTurn deletes the whole entry (verified semantics), not zeroes counters.
    assert.equal(state.sessions.has("ses_r"), false);
  });

  it("non-user items do not reset", () => {
    const state = createLoopState();
    seedCounts(state, "ses_s");
    for (const t of ["synthetic", "compaction", "move"]) {
      assert.equal(handleSessionEvent(state, {
        type: "session.inbox.enqueued",
        data: { sessionID: "ses_s", inboxID: "m", item: { type: t } },
      }), null);
    }
    assert.equal(state.sessions.has("ses_s"), true); // untouched
  });

  it("deleted event forgets the session", () => {
    const state = createLoopState();
    seedCounts(state, "ses_d");
    const r = handleSessionEvent(state, { type: "session.deleted", data: { sessionID: "ses_d" } });
    assert.equal(r, "forget");
    assert.equal(state.sessions.has("ses_d"), false);
  });

  it("malformed envelope is ignored without throwing", () => {
    const state = createLoopState();
    seedCounts(state, "ses_m");
    assert.equal(handleSessionEvent(state, { type: "session.inbox.enqueued" }), null);
    assert.equal(
      handleSessionEvent(state, { type: "session.inbox.enqueued", data: {} as any }), null);
    assert.equal(state.sessions.has("ses_m"), true); // still there
  });
});

describe("fresh loop after progress resets the ladder", () => {
  it("nudge after a mutation restarts the ladder at nudge", () => {
    const state = createLoopState();
    const opts = DEFAULT_OPTIONS;
    const input = { command: "grep foo" };
    const first = Array.from({ length: 3 }, (_, i) =>
      step(state, opts, "reset_a", `a${i}`, "shell", input, "hit"));
    assert.deepEqual(first, ["allow", "allow", "nudge"]);
    // A mutating edit bumps the epoch and clears the call history.
    assert.equal(step(state, opts, "reset_a", "e0", "edit", { path: "a.ts" }), "allow");
    const second = Array.from({ length: 3 }, (_, i) =>
      step(state, opts, "reset_a", `b${i}`, "shell", input, "hit"));
    assert.deepEqual(second, ["allow", "allow", "nudge"]);
  });

  it("nudge after interrupt-level escalation restarts at nudge", () => {
    const state = createLoopState();
    const opts = DEFAULT_OPTIONS;
    const input = { command: "grep foo" };
    const first = Array.from({ length: 3 }, (_, i) =>
      step(state, opts, "reset_b", `a${i}`, "shell", input, "hit"));
    assert.deepEqual(first, ["allow", "allow", "nudge"]);
    // Escalate: block×3 then compact (step skips recordAfter for these).
    const rest = Array.from({ length: 4 }, (_, i) =>
      step(state, opts, "reset_b", `b${i}`, "shell", input, "hit"));
    assert.deepEqual(rest, ["block", "block", "block", "compact"]);
    assert.equal(step(state, opts, "reset_b", "e0", "edit", { path: "a.ts" }), "allow");
    const second = Array.from({ length: 3 }, (_, i) =>
      step(state, opts, "reset_b", `c${i}`, "shell", input, "hit"));
    assert.deepEqual(second, ["allow", "allow", "nudge"]);
  });

  it("without a mutation the ladder keeps escalating (regression)", () => {
    const state = createLoopState();
    const opts = DEFAULT_OPTIONS;
    const input = { command: "grep foo" };
    const first = Array.from({ length: 3 }, (_, i) =>
      step(state, opts, "reset_c", `a${i}`, "shell", input, "hit"));
    assert.deepEqual(first, ["allow", "allow", "nudge"]);
    // No edit: epoch unchanged, so no reset — the next detection blocks.
    assert.equal(step(state, opts, "reset_c", "b0", "shell", input, "hit"), "block");
  });
});

describe("compact rung", () => {
  it("loop → nudge → block×3 → compact → interrupt", () => {
    const state = createLoopState();
    const opts = DEFAULT_OPTIONS;
    const input = { command: "grep foo *.ts" };
    const first = Array.from({ length: 3 }, (_, i) =>
      step(state, opts, "cmp_a", `a${i}`, "shell", input, "hit"));
    assert.deepEqual(first, ["allow", "allow", "nudge"]);
    const rest = Array.from({ length: 4 }, (_, i) =>
      step(state, opts, "cmp_a", `b${i}`, "shell", input, "hit"));
    assert.deepEqual(rest, ["block", "block", "block", "compact"]);
    assert.equal(step(state, opts, "cmp_a", "c0", "shell", input, "hit"), "interrupt");
  });

  it("compactAfterBlocks: 2 fires compact twice, then interrupt", () => {
    const state = createLoopState();
    const opts = resolveOptions({ ...DEFAULT_OPTIONS, compactAfterBlocks: 2 });
    const input = { command: "grep foo *.ts" };
    const first = Array.from({ length: 3 }, (_, i) =>
      step(state, opts, "cmp_b", `a${i}`, "shell", input, "hit"));
    assert.deepEqual(first, ["allow", "allow", "nudge"]);
    const rest = Array.from({ length: 4 }, (_, i) =>
      step(state, opts, "cmp_b", `b${i}`, "shell", input, "hit"));
    assert.deepEqual(rest, ["block", "block", "block", "compact"]);
    assert.equal(step(state, opts, "cmp_b", "c0", "shell", input, "hit"), "compact");
    assert.equal(step(state, opts, "cmp_b", "c1", "shell", input, "hit"), "interrupt");
  });

  it("compact does not increment blockCount", () => {
    const state = createLoopState();
    const opts = resolveOptions({ ...DEFAULT_OPTIONS, compactAfterBlocks: 2 });
    const input = { command: "grep foo *.ts" };
    const first = Array.from({ length: 3 }, (_, i) =>
      step(state, opts, "cmp_c", `a${i}`, "shell", input, "hit"));
    assert.deepEqual(first, ["allow", "allow", "nudge"]);
    const rest = Array.from({ length: 4 }, (_, i) =>
      step(state, opts, "cmp_c", `b${i}`, "shell", input, "hit"));
    assert.deepEqual(rest, ["block", "block", "block", "compact"]);
    assert.equal(step(state, opts, "cmp_c", "c0", "shell", input, "hit"), "compact");
    assert.equal(step(state, opts, "cmp_c", "c1", "shell", input, "hit"), "interrupt");
  });

  it("epoch reset clears compactCount", () => {
    const state = createLoopState();
    const opts = DEFAULT_OPTIONS;
    const input = { command: "grep foo *.ts" };
    const first = Array.from({ length: 3 }, (_, i) =>
      step(state, opts, "cmp_d", `a${i}`, "shell", input, "hit"));
    assert.deepEqual(first, ["allow", "allow", "nudge"]);
    const rest = Array.from({ length: 4 }, (_, i) =>
      step(state, opts, "cmp_d", `b${i}`, "shell", input, "hit"));
    assert.deepEqual(rest, ["block", "block", "block", "compact"]);
    assert.equal(step(state, opts, "cmp_d", "e0", "edit", { path: "a.ts" }), "allow");
    const second = Array.from({ length: 3 }, (_, i) =>
      step(state, opts, "cmp_d", `f${i}`, "shell", input, "hit"));
    assert.deepEqual(second, ["allow", "allow", "nudge"]);
    const third = Array.from({ length: 4 }, (_, i) =>
      step(state, opts, "cmp_d", `g${i}`, "shell", input, "hit"));
    assert.deepEqual(third, ["block", "block", "block", "compact"]);
  });

  it("compact-rung edit resets progress and the ladder", () => {
    const state = createLoopState();
    const opts = DEFAULT_OPTIONS;
    const sid = "ce1";
    const input = { command: "grep foo" };
    // Drive shell calls until the compact rung fires.
    let action = "";
    let i = 0;
    while (action !== "compact") {
      action = step(state, opts, sid, `ce${i}`, "shell", input, "hit");
      i++;
    }
    // The compact-rung edit is recorded as pending, so it bumps the epoch and clears calls.
    assert.equal(step(state, opts, sid, "ce_edit", "edit",
      { path: "a.ts", oldString: "x", newString: "y" }, "ok"), "allow");
    assert.equal(state.sessions.get(sid)!.mutationEpoch, 1);
    assert.equal(state.sessions.get(sid)!.calls.length, 1);
    assert.equal(state.sessions.get(sid)!.calls[0].tool, "edit");
    assert.equal(state.sessions.get(sid)!.calls[0].mutationEpoch, 1);
    // Ladder restarts at nudge, not interrupt.
    const after = Array.from({ length: 3 }, (_, j) =>
      step(state, opts, sid, `ce_after${j}`, "shell", input, "hit"));
    assert.deepEqual(after, ["allow", "allow", "nudge"]);
  });

  it("compact-rung call with changed result allows the next repeat", () => {
    const state = createLoopState();
    const opts = DEFAULT_OPTIONS;
    const sid = "ce2";
    const input = { command: "grep foo" };
    const lead = Array.from({ length: 6 }, (_, i) =>
      step(state, opts, sid, `ce${i}`, "shell", input, "hit"));
    assert.deepEqual(lead, ["allow", "allow", "nudge", "block", "block", "block"]);
    assert.equal(step(state, opts, sid, "ce_compact", "shell", input, "changed"), "compact");
    assert.equal(step(state, opts, sid, "ce_next", "shell", input, "hit"), "allow");
  });
});

describe("stale counters suppress nudges after restart-style reuse", () => {
  it("without resetTurn, second cycle blocks instead of nudging", () => {
    const state = createLoopState();
    const opts = DEFAULT_OPTIONS;
    const input = { command: "grep foo" };
    // first turn loops → nudge fires once, then block escalates
    Array.from({ length: 3 }, (_, i) => step(state, opts, "ses_x", `a${i}`, "shell", input));
    assert.equal(step(state, opts, "ses_x", "b0", "shell", input), "block");
    // same session reused later WITHOUT any user-enqueue event reaching us…
    const next = Array.from({ length: 4 }, (_, i) =>
      step(state, opts, "ses_x", `c${i}`, "shell", input));
    // …blocks forever because counts never cleared — documents why dispatch matters.
    assert.ok(next.includes("block"));
    assert.ok(!next.includes("nudge"));
  });
});
describe("edit loop repro", () => {
  it("alternating apply/revert edits nudges on the 6th call", () => {
    const state = createLoopState();
    const opts = DEFAULT_OPTIONS;
    const apply = {
      path: "/f.ts",
      oldString: `/** Drain the queue, skipping items already marked done. */
export function processQueue(items: QueueItem[]): Result[] {
  const results: Result[] = [];
  const pending = items.filter((item) => !item.done);
  for (const item of pending) {
    if (item.done) {
      results.push(item);
      continue;
    }
    const next = handle(item);
    if (next) {
      results.push(next);
    }
  }
  return results;
}

/** Handle a single queue item, returning its result. */
export function handle(item: QueueItem): Result | undefined {
  if (item.kind === "skip") {
    return undefined;
  }
  const value = transform(item);
  if (value === undefined) {
    return undefined;
  }
  return { id: item.id, value };
}

/** Transform a queue item into its payload value. */
export function transform(item: QueueItem): string | undefined {
  const raw = item.payload;
  if (typeof raw === "string") {
    return raw.trim();
  }
  if (Array.isArray(raw)) {
    return raw.join(" ");
  }
  return undefined;
}

/** Summarize results for the audit log. */
export function summarize(results: Result[]): string {
  const done = results.filter((r) => r.value !== undefined);
  return done.length + " of " + results.length + " items processed";
}

/** Format a single result line for the report. */
export function formatLine(result: Result): string {
  const value = result.value ?? "<none>";
  return result.id + ": " + value;
}

/** Render the full report from a list of results. */
export function renderReport(results: Result[]): string {
  const lines = results.map(formatLine);
  return lines.join("\n");
}

/** Parse a report line back into a result record. */
export function parseLine(line: string): Result | undefined {
  const idx = line.indexOf(":");
  if (idx === -1) {
    return undefined;
  }
  const id = line.slice(0, idx);
  const value = line.slice(idx + 2);
  return { id, value };
}

/** Collect all parsed results from a rendered report. */
export function collectReport(report: string): Result[] {
  const lines = report.split("\n");
  const parsed: Result[] = [];
  for (const line of lines) {
    const result = parseLine(line);
    if (result) {
      parsed.push(result);
    }
  }
  return parsed;
}`,
      newString: `/** Drain the queue, skipping items already marked done. */
export function processQueue(items: QueueItem[]): Result[] {
  const results: Result[] = [];
  // One escalation per step.
  const pending = items.filter((item) => !item.done);
  for (const item of pending) {
    if (item.done) {
      results.push(item);
      continue;
    }
    const next = handle(item);
    if (next) {
      results.push(next);
    }
  }
  return results;
}

/** Handle a single queue item, returning its result. */
export function handle(item: QueueItem): Result | undefined {
  if (item.kind === "skip") {
    return undefined;
  }
  const value = transform(item);
  if (value === undefined) {
    return undefined;
  }
  return { id: item.id, value };
}

/** Transform a queue item into its payload value. */
export function transform(item: QueueItem): string | undefined {
  const raw = item.payload;
  if (typeof raw === "string") {
    return raw.trim();
  }
  if (Array.isArray(raw)) {
    return raw.join(" ");
  }
  return undefined;
}

/** Summarize results for the audit log. */
export function summarize(results: Result[]): string {
  const done = results.filter((r) => r.value !== undefined);
  return done.length + " of " + results.length + " items processed";
}

/** Format a single result line for the report. */
export function formatLine(result: Result): string {
  const value = result.value ?? "<none>";
  return result.id + ": " + value;
}

/** Render the full report from a list of results. */
export function renderReport(results: Result[]): string {
  const lines = results.map(formatLine);
  return lines.join("\n");
}

/** Parse a report line back into a result record. */
export function parseLine(line: string): Result | undefined {
  const idx = line.indexOf(":");
  if (idx === -1) {
    return undefined;
  }
  const id = line.slice(0, idx);
  const value = line.slice(idx + 2);
  return { id, value };
}

/** Collect all parsed results from a rendered report. */
export function collectReport(report: string): Result[] {
  const lines = report.split("\n");
  const parsed: Result[] = [];
  for (const line of lines) {
    const result = parseLine(line);
    if (result) {
      parsed.push(result);
    }
  }
  return parsed;
}`,
    };
    const revert = { path: "/f.ts", oldString: apply.newString, newString: apply.oldString };
    const inputs = [apply, revert, apply, revert, apply, revert];
    const actions = inputs.map((input, i) =>
      step(state, opts, "editloop", `e${i}`, "edit", input, "Edited f.ts (1 replacement)"));
    assert.equal(actions[5], "nudge");
  });

  it("six identical repeated edits nudge on the 6th call", () => {
    const state = createLoopState();
    const opts = DEFAULT_OPTIONS;
    const input = { path: "/f.ts", oldString: "A", newString: "B" };
    const actions = Array.from({ length: 6 }, (_, i) =>
      step(state, opts, "editloop2", `e${i}`, "edit", input, "Edited f.ts (1 replacement)"));
    assert.equal(actions[5], "nudge");
  });
});
