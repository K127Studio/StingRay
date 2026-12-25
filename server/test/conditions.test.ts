import { test } from "node:test";
import assert from "node:assert/strict";
import { cleanConditions, matchRecord } from "../src/core/conditions.js";

test("conditions compare the record, and the record with how it was", () => {
  const was = { status: "draft", price: 10 };
  const is = { status: "ready", price: 10 };
  assert.equal(matchRecord({ status: "ready", price: { _gte: 10 } }, is, was), true);
  assert.equal(matchRecord({ _changed: ["status"] }, is, was), true);
  assert.equal(matchRecord({ _changed: ["price"] }, is, was), false);
});

test("_became: true only the moment the record starts to match", () => {
  const became = { _became: { status: "ready" } };
  assert.equal(matchRecord(became, { status: "ready" }, { status: "draft" }), true);
  assert.equal(matchRecord(became, { status: "ready" }, { status: "ready" }), false, "it already did");
  assert.equal(matchRecord(became, { status: "draft" }, { status: "ready" }), false);
  assert.equal(matchRecord(became, { status: "ready" }, null), true, "a new record");
});

test("conditions that could never work are refused when they are saved", () => {
  assert.equal(cleanConditions(null), null);
  assert.equal(cleanConditions({}), null);
  assert.deepEqual(cleanConditions({ _or: [{ a: 1 }, { _became: { b: { _null: false } } }] }), { _or: [{ a: 1 }, { _became: { b: { _null: false } } }] });
  for (const wrong of ["text", [], { a: { _like: "x" } }, { _or: { a: 1 } }, { _not: "x" }, { _sometimes: {} }, { _became: { a: { _nope: 1 } } }]) assert.throws(() => cleanConditions(wrong), /[Cc]ondition/, JSON.stringify(wrong));
});
