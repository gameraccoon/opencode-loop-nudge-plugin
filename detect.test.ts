import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_OPTIONS, assignClusterId, assignClusterIdWithPending, canonicalize, detectLoop,
  detectStepLoop, isExempt, isMutatingTool, isStagnant, levenshtein, nearEqual, resolveOptions,
  resultFingerprint,
} from "./detect.ts";
import type { StepRecord } from "./detect.ts";

describe("levenshtein", () => {
  it("identical strings are 0", () => assert.equal(levenshtein("grep asdf:10", "grep asdf:10"), 0));
  it("kitten/sitting is 3", () => assert.equal(levenshtein("kitten", "sitting"), 3));
  it("single char edit is 1", () => assert.equal(levenshtein("grep asdf:10", "grep asdf:20"), 1));
});

const opts = { maxEditDistance: 4, similarityThreshold: 0.9 };

describe("nearEqual", () => {
  it("one-char edit in short strings", () =>
    assert.equal(nearEqual("grep asdf:10", "grep asdf:20", opts), true));
  it("one-char edit in longer strings", () =>
    assert.equal(nearEqual("grep Someting*Something", "grep Something*Something", opts), true));
  it("different words are not near", () =>
    assert.equal(nearEqual("grep foo", "cat baz", opts), false));
  // distance("grep foo", "cat baz") = 5 > maxEditDistance 4
  it("60-char strings differing by 1 char", () => {
    const a = "x".repeat(60);
    assert.equal(nearEqual(a, a.slice(0, 30) + "y" + a.slice(31), opts), true);
  });
  it("20-char strings differing by 5 chars", () => {
    const a = "z".repeat(20);
    assert.equal(nearEqual(a, a.slice(0, 10) + "wxywx" + a.slice(15), opts), false);
  });
  it("long identical strings short-circuit to true", () => {
    const a = "x".repeat(5000);
    assert.equal(nearEqual(a, a, DEFAULT_OPTIONS), true);
  });
  it("fuzzy disabled above 4096 chars", () =>
    assert.equal(nearEqual("x".repeat(5000), "x".repeat(4999) + "y", DEFAULT_OPTIONS), false));
  it("still fuzzy at the 4096 limit", () =>
    assert.equal(nearEqual("x".repeat(4096), "x".repeat(4095) + "y", DEFAULT_OPTIONS), true));
});

describe("canonicalize", () => {
  it("shell command ignores description/timeout and collapses whitespace", () => {
    const a = canonicalize("shell", { command: "echo  hi\n  there", description: "d", timeout: 5000 });
    const b = canonicalize("shell", { command: "echo hi there", description: "other", timeout: 9000 });
    assert.equal(a.normalized, b.normalized);
  });
  it("~ and $HOME become <HOME>", () => {
    const a = canonicalize("shell", { command: "cat ~/notes.txt" });
    const b = canonicalize("shell", { command: "cat $HOME/notes.txt" });
    assert.equal(a.normalized, b.normalized);
    assert.match(a.signature, /<HOME>/);
  });
  it("~ and $HOME only expand as path prefixes, not inside words", () => {
    const a = canonicalize("shell", { command: "grep 'a~b' x" });
    const b = canonicalize("shell", { command: "grep 'a$HOMEb' x" });
    assert.notEqual(a.normalized, b.normalized);
    assert.ok(!a.normalized.includes("<HOME>"));
    assert.ok(!b.normalized.includes("<HOME>"));
    assert.equal(canonicalize("shell", { command: "echo $HOMEBREW" }).normalized, "echo $HOMEBREW");
    assert.equal(canonicalize("shell", { command: "tr '~' ' '" }).normalized, "tr '~' ' '");
  });
  it("grep keeps pattern+flags and ignores path", () => {
    const a = canonicalize("grep", { pattern: "TODO", flags: ["-n"], path: "/a/b" });
    const b = canonicalize("grep", { pattern: "TODO", flags: ["-n"], path: "/x/y" });
    assert.equal(a.normalized, b.normalized);
  });
  it("unknown tool serializes with sorted keys, strips description recursively", () => {
    const a = canonicalize("custom", { b: 1, a: { nested: 2, description: "x" } });
    const b = canonicalize("custom", { a: { nested: 2, description: "y" }, b: 1 });
    assert.equal(a.normalized, b.normalized);
  });
  it("cyclic input does not throw", () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    assert.ok(canonicalize("custom", cyclic).signature.includes("[circular]"));
  });
});

describe("assignClusterId", () => {
  const recs = [
    { signature: "grep asdf:10", clusterId: 0 },
    { signature: "grep asdf:20", clusterId: 0 },
    { signature: "grep asdf:30", clusterId: 0 },
  ] as any[];
  it("near signature reuses cluster", () =>
    assert.equal(assignClusterId("grep asdf:40", recs, 1, opts), 0));
  it("different signature gets next id", () =>
    assert.equal(assignClusterId("grep zzz", recs, 1, opts), 1));
});

describe("assignClusterIdWithPending", () => {
  const recs = [
    { signature: "grep asdf:10", clusterId: 0 },
    { signature: "grep asdf:20", clusterId: 0 },
    { signature: "grep asdf:30", clusterId: 0 },
  ] as any[];
  const pending = [
    { signature: "grep asdf:40", clusterId: 1 },
    { signature: "grep zzz", clusterId: 2 },
  ] as any[];
  const recentSigs = [
    { signature: "grep wwwwwww", clusterId: 4 },
    { signature: "grep zzz", clusterId: 5 },
  ] as any[];

  it("pending-only match returns the pending call's cluster id", () =>
    assert.equal(assignClusterIdWithPending("grep zzz", recs, pending, [], 3, opts), 2));
  it("no match in recent or pending returns nextClusterId", () =>
    // "cat baz" is far from both the recent "grep asdf:*" records and the
    // pending "grep asdf:40"/"grep zzz" signatures (distance > maxEditDistance).
    assert.equal(assignClusterIdWithPending("cat baz", recs, pending, [], 3, opts), 3));
  it("completed match wins over pending (order check)", () => {
    // "grep asdf:40" is near-equal to both recs[2] ("grep asdf:30", id 0)
    // and pending[0] ("grep asdf:40", id 1); recent must win.
    assert.equal(assignClusterIdWithPending("grep asdf:40", recs, pending, [], 3, opts), 0);
  });
  it("pending match with empty recent still reuses cluster id", () =>
    assert.equal(assignClusterIdWithPending("grep zzz", [], pending, [], 3, opts), 2));
  it("recentSigs-only match returns that cluster id", () =>
    // "grep wwwwwww" is far from recs and pending (distance > maxEditDistance)
    // but near-equal to recentSigs[0].
    assert.equal(assignClusterIdWithPending("grep wwwwwww", recs, pending, recentSigs, 3, opts), 4));
  it("recentSigs is scanned last: pending wins over recentSigs", () => {
    // "grep zzz" matches pending[1] (id 2) and recentSigs[1] (id 5); pending
    // is scanned first, so the pending cluster id must win.
    assert.equal(assignClusterIdWithPending("grep zzz", recs, pending, recentSigs, 3, opts), 2);
  });
});

describe("detectLoop", () => {
  it("period 1", () => assert.equal(detectLoop([1, 1, 1], 3, 4)?.period, 1));
  it("period 2", () => assert.equal(detectLoop([1, 2, 1, 2, 1, 2], 3, 4)?.period, 2));
  it("period 3", () => assert.equal(detectLoop([1, 2, 3, 1, 2, 3, 1, 2, 3], 3, 4)?.period, 3));
  it("period 4", () => assert.equal(detectLoop([1, 2, 3, 4, 1, 2, 3, 4, 1, 2, 3, 4], 3, 4)?.period, 4));
  it("no loop", () => assert.equal(detectLoop([1, 2, 3, 1, 2, 4, 1, 2, 5], 3, 4), undefined));
  it("all-same period-1 pattern with period 2 is skipped", () =>
    assert.equal(detectLoop([1, 2, 1, 2], 3, 4), undefined));
});

describe("detectStepLoop", () => {
  const step = (messageID: string, clusterIds: number[]): StepRecord => ({ messageID, clusterIds });

  it("3 identical steps match with period 1", () => {
    const steps = [step("m0", [1, 2, 3]), step("m1", [1, 2, 3]), step("m2", [1, 2, 3])];
    const match = detectStepLoop(steps, 3, 4);
    assert.ok(match);
    assert.equal(match.period, 1);
    assert.deepEqual(match.pattern, ["1,2,3"]);
  });

  it("2 identical steps below repeatCount=3 do not match", () => {
    const steps = [step("m0", [1, 2, 3]), step("m1", [1, 2, 3])];
    assert.equal(detectStepLoop(steps, 3, 4), undefined);
  });

  it("steps with different cluster-id sets do not match", () => {
    const steps = [
      step("m0", [1, 2, 3]), step("m1", [1, 2, 3]), step("m2", [1, 2, 4]),
    ];
    assert.equal(detectStepLoop(steps, 3, 4), undefined);
  });

  it("period-2 step cycle (A,B,A,B,A,B) matches period 2", () => {
    const steps = [
      step("m0", [1]), step("m1", [2]), step("m2", [1]), step("m3", [2]),
      step("m4", [1]), step("m5", [2]),
    ];
    const match = detectStepLoop(steps, 3, 4);
    assert.ok(match);
    assert.equal(match.period, 2);
    assert.deepEqual(match.pattern, ["1", "2"]);
  });

  it("clusterIds are order-insensitive", () => {
    const steps = [step("m0", [2, 1, 3]), step("m1", [1, 2, 3]), step("m2", [3, 2, 1])];
    const match = detectStepLoop(steps, 3, 4);
    assert.ok(match);
    assert.equal(match.period, 1);
  });
});

describe("resultFingerprint", () => {
  it("strips timestamps, addresses and durations", () => {
    const fp = resultFingerprint("2024-01-02T03:04:05Z at 0xdeadbeef took 120ms");
    assert.equal(fp, "<TS> at <ADDR> took <DUR>");
  });
  it("joins text content blocks", () => {
    const fp = resultFingerprint({ content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] });
    assert.equal(fp, "a b");
  });
  it("caps at 8000 chars", () =>
    assert.equal(resultFingerprint("x".repeat(20000)).length, 8000));
  it("normalizes timestamps after the 8000-char prefix", () => {
    const prefix = "x".repeat(7900);
    const a = resultFingerprint(prefix + "2026-01-01T00:00:00Z");
    const b = resultFingerprint(prefix + "2026-01-02T00:00:00Z");
    const c = resultFingerprint(prefix + "2026-01-01T00:00:00Z extra");
    assert.ok(a.includes("<TS>"));
    assert.ok(b.includes("<TS>"));
    assert.equal(a, b);
    assert.notEqual(a, c);
  });
});

describe("isStagnant", () => {
  it("identical hash", () => assert.equal(isStagnant("abc", ["abc"]), true));
  it("near-identical (1-char diff)", () => assert.equal(isStagnant("grep asdf:10", ["grep asdf:11"]), true));
  it("different hash", () => assert.equal(isStagnant("grep foo", ["grep bar baz qux"]), false));
  it("undefined current", () => assert.equal(isStagnant(undefined, ["abc"]), false));
});

describe("isExempt", () => {
  const ex = { exemptTools: ["skill"], exemptCommands: ["sleep *", "*install*"] };
  it("exempt tool", () => assert.equal(isExempt("skill", "anything", ex), true));
  it("exempt tool is case-insensitive", () => assert.equal(isExempt("SKILL", "anything", ex), true));
  it("exempt command sleep", () => assert.equal(isExempt("shell", "sleep 5", ex), true));
  it("exempt command install", () => assert.equal(isExempt("shell", "npm install foo", ex), true));
  it("non-exempt command", () => assert.equal(isExempt("shell", "grep foo", ex), false));
  it("command globs only apply to shell tool", () => {
    assert.equal(isExempt("edit", "npm install foo", DEFAULT_OPTIONS), false);
    assert.equal(isExempt("shell", "sleep 5", DEFAULT_OPTIONS), true);
  });
});

describe("isMutatingTool", () => {
  it("mutating tools", () => {
    for (const t of ["edit", "write", "patch", "apply_patch"]) assert.equal(isMutatingTool(t), true);
  });
  it("non-mutating tools", () => {
    for (const t of ["shell", "read"]) assert.equal(isMutatingTool(t), false);
  });
});

describe("resolveOptions", () => {
  it("undefined gives defaults", () => assert.deepEqual(resolveOptions(undefined), {
    mode: "nudge-then-block", repeatCount: 3, maxPeriod: 4, maxEditDistance: 4,
    similarityThreshold: 0.9, requireStagnantOutput: true, maxBlocksPerTurn: 3,
    compactAfterBlocks: 1,
    historyWindow: 24, maxTrackedSessions: 200, exemptTools: ["skill"],
    exemptCommands: ["sleep *", "watch *", "*install*", "*bootstrap*"],
  }));
  it("merges overrides", () => {
    const o = resolveOptions({ repeatCount: 2, maxPeriod: 8 });
    assert.equal(o.repeatCount, 2);
    assert.equal(o.maxPeriod, 8);
  });
  it("clamps and falls back on bad values", () => {
    const o = resolveOptions({ mode: "bad", repeatCount: 999, similarityThreshold: 5 });
    assert.equal(o.mode, "nudge-then-block");
    assert.equal(o.repeatCount, 64);
    assert.equal(o.similarityThreshold, 1);
  });
  it("non-array exemptTools falls back to defaults", () => {
    const o = resolveOptions({ exemptTools: "nope" });
    assert.deepEqual(o.exemptTools, ["skill"]);
  });
});