import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  DEFAULT_GOAL_GATE,
  loadGoalGateConfig,
  parseVerdict,
  precheckObjective,
  saveGoalGateModel,
} from "../dist/goal-gate.js";

test("parseVerdict: clean JSON", () => {
  const v = parseVerdict('{"verdict":"pass","reasons":[]}');
  assert.deepEqual(v, { verdict: "pass", reasons: [] });
});

test("parseVerdict: fenced JSON", () => {
  const v = parseVerdict('```json\n{"verdict":"fail","reasons":["Add verification."]}\n```');
  assert.deepEqual(v, { verdict: "fail", reasons: ["Add verification."] });
});

test("parseVerdict: prose-wrapped JSON", () => {
  const v = parseVerdict('Here is my judgment: {"verdict":"pass","reasons":[]} — done.');
  assert.deepEqual(v, { verdict: "pass", reasons: [] });
});

test("parseVerdict: garbage returns undefined", () => {
  assert.equal(parseVerdict("not json at all"), undefined);
  assert.equal(parseVerdict("{broken"), undefined);
});

test("parseVerdict: wrong shape returns undefined", () => {
  assert.equal(parseVerdict('{"verdict":"maybe","reasons":[]}'), undefined);
  assert.equal(parseVerdict('{"verdict":"pass","reasons":"nope"}'), undefined);
  assert.equal(parseVerdict('{"verdict":"pass"}'), undefined);
});

test("precheckObjective: empty and non-string", () => {
  assert.match(precheckObjective(""), /non-empty/);
  assert.match(precheckObjective("   "), /non-empty/);
  assert.match(precheckObjective(null), /non-empty/);
  assert.match(precheckObjective(42), /non-empty/);
});

test("precheckObjective: 4000+ chars rejected", () => {
  assert.match(precheckObjective("x".repeat(4000)), /4000/);
});

test("precheckObjective: valid returns undefined", () => {
  assert.equal(precheckObjective("Ship the feature with tests green."), undefined);
});

test("loadGoalGateConfig: defaults when missing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-goal-gate-"));
  const cfg = loadGoalGateConfig(dir, path.join(dir, "agent"));
  assert.deepEqual(cfg, DEFAULT_GOAL_GATE);
});

test("loadGoalGateConfig: project overrides user per-field", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coord-goal-gate-"));
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(agentDir, { recursive: true });

  fs.writeFileSync(
    path.join(agentDir, "coord-omp.yml"),
    ["goalGate:", "  mode: warn", "  model: user/model", "  instructions: user note"].join("\n"),
  );
  fs.writeFileSync(
    path.join(root, "coord-omp.yml"),
    ["goalGate:", "  mode: off", "  model: project/model"].join("\n"),
  );

  const cfg = loadGoalGateConfig(root, agentDir);
  assert.equal(cfg.mode, "off");
  assert.equal(cfg.model, "project/model");
  assert.equal(cfg.instructions, "user note");
});

test("loadGoalGateConfig: malformed file falls back", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coord-goal-gate-"));
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(root, "coord-omp.yml"), "goalGate: {{{not valid");

  const cfg = loadGoalGateConfig(root, agentDir);
  assert.deepEqual(cfg, DEFAULT_GOAL_GATE);
});

test("loadGoalGateConfig: instructions block scalar parsed", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coord-goal-gate-"));
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(agentDir, { recursive: true });

  fs.writeFileSync(
    path.join(agentDir, "coord-omp.yml"),
    ["goalGate:", "  instructions: |", "    line one", "    line two"].join("\n"),
  );

  const cfg = loadGoalGateConfig(root, agentDir);
  assert.equal(cfg.instructions, "line one\nline two");
});

test("loadGoalGateConfig: quoted values stripped", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coord-goal-gate-"));
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(agentDir, { recursive: true });

  fs.writeFileSync(
    path.join(agentDir, "coord-omp.yml"),
    ['goalGate:', '  mode: "block"', '  model: "provider/id"'].join("\n"),
  );

  const cfg = loadGoalGateConfig(root, agentDir);
  assert.equal(cfg.mode, "block");
  assert.equal(cfg.model, "provider/id");
});

test("loadGoalGateConfig: invalid mode ignored", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "coord-goal-gate-"));
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(agentDir, { recursive: true });

  fs.writeFileSync(path.join(agentDir, "coord-omp.yml"), ["goalGate:", "  mode: aggressive"].join("\n"));

  const cfg = loadGoalGateConfig(root, agentDir);
  assert.equal(cfg.mode, "block");
});

test("saveGoalGateModel: creates file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-goal-gate-"));
  const agentDir = path.join(dir, "agent");

  saveGoalGateModel("picker/choice", agentDir);

  const text = fs.readFileSync(path.join(agentDir, "coord-omp.yml"), "utf8");
  assert.match(text, /goalGate:/);
  assert.match(text, /model: picker\/choice/);
});

test("saveGoalGateModel: updates model preserving instructions", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "coord-goal-gate-"));
  const agentDir = path.join(dir, "agent");
  fs.mkdirSync(agentDir, { recursive: true });

  fs.writeFileSync(
    path.join(agentDir, "coord-omp.yml"),
    ["goalGate:", "  mode: warn", "  model: old/model", "  instructions: |", "    keep me"].join("\n"),
  );

  saveGoalGateModel("new/model", agentDir);

  const text = fs.readFileSync(path.join(agentDir, "coord-omp.yml"), "utf8");
  assert.match(text, /model: new\/model/);
  assert.match(text, /mode: warn/);
  assert.match(text, /instructions: \|/);
  assert.match(text, /keep me/);
  assert.doesNotMatch(text, /old\/model/);
});
