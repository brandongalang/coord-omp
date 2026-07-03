import assert from "node:assert/strict";
import { test } from "node:test";
import { hasContractBlock, isParseError, parseContract, pathInScope } from "../dist/contract.js";

const VALID = [
  "Do the work described here.",
  "```coord-contract",
  "deliverable: Extract pagination into src/api/pagination.ts with tests passing.",
  "scope_paths: src/api/**, tests/api/**",
  "strict: false",
  "gates: plan",
  "```",
].join("\n");

test("parses a valid contract block", () => {
  const c = parseContract(VALID);
  assert.ok(!isParseError(c));
  assert.equal(c.deliverable, "Extract pagination into src/api/pagination.ts with tests passing.");
  assert.deepEqual(c.scope_paths, ["src/api/**", "tests/api/**"]);
  assert.equal(c.strict, false);
  assert.deepEqual(c.gates, ["plan"]);
});

test("missing block is a parse error", () => {
  const c = parseContract("just an assignment, no contract");
  assert.ok(isParseError(c));
  assert.ok(!hasContractBlock("nope"));
});

test("deliverable is required", () => {
  const c = parseContract("```coord-contract\nscope_paths: src/**\n```");
  assert.ok(isParseError(c));
  assert.match(c.error, /deliverable/);
});

test("unknown gate rejected", () => {
  const c = parseContract("```coord-contract\ndeliverable: x\ngates: review\n```");
  assert.ok(isParseError(c));
  assert.match(c.error, /unknown gate/);
});

test("malformed line rejected", () => {
  const c = parseContract("```coord-contract\ndeliverable: x\nnot a key value\n```");
  assert.ok(isParseError(c));
});

test("scope omitted means unscoped", () => {
  const c = parseContract("```coord-contract\ndeliverable: x\n```");
  assert.ok(!isParseError(c));
  assert.deepEqual(c.scope_paths, []);
  assert.ok(pathInScope("anything/at/all.ts", c.scope_paths));
});

test("glob matching: ** crosses directories", () => {
  assert.ok(pathInScope("src/api/deep/nested/file.ts", ["src/api/**"]));
  assert.ok(!pathInScope("src/auth/session.ts", ["src/api/**"]));
});

test("glob matching: * stays within a segment", () => {
  assert.ok(pathInScope("src/api/index.ts", ["src/api/*.ts"]));
  assert.ok(!pathInScope("src/api/deep/index.ts", ["src/api/*.ts"]));
});

test("bare directory prefix covers subtree", () => {
  assert.ok(pathInScope("src/api/handlers/get.ts", ["src/api"]));
  assert.ok(!pathInScope("src/apix/get.ts", ["src/api"]));
});

test("exact file match", () => {
  assert.ok(pathInScope("src/types.ts", ["src/types.ts"]));
  assert.ok(!pathInScope("src/types2.ts", ["src/types.ts"]));
});

test("**/ prefix matches at root too", () => {
  assert.ok(pathInScope("file.test.ts", ["**/*.test.ts"]));
  assert.ok(pathInScope("deep/dir/file.test.ts", ["**/*.test.ts"]));
});
