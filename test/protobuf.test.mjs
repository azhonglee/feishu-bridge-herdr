import test from "node:test";
import assert from "node:assert/strict";
import { pbNumber, pbString } from "../lib/protobuf.mjs";
import { bytes, fixed32, fixed64, int, msg } from "./pb-helpers.mjs";

const STEP = msg(
  int(1, 15),
  fixed64(2),
  fixed32(3),
  bytes(5, msg(bytes(1, int(1, 1796891525)), bytes(6, int(1, 2 ** 40 + 5)))),
  bytes(20, msg(bytes(1, "结论：不是代码问题"), bytes(3, "thinking"))),
);

test("finds nested strings and numbers, past fixed-width fields", () => {
  assert.equal(pbString(STEP, [20, 1]), "结论：不是代码问题");
  assert.equal(pbNumber(STEP, [1]), 15);
  assert.equal(pbNumber(STEP, [5, 1, 1]), 1796891525);
  assert.equal(pbNumber(STEP, [5, 6, 1]), 2 ** 40 + 5);
});

test("a missing field, a path through a number or a broken buffer gives null", () => {
  assert.equal(pbString(STEP, [20, 2]), null);
  assert.equal(pbString(STEP, [1, 1]), null);
  assert.equal(pbNumber(STEP, [20, 1]), null);
  assert.equal(pbString(STEP.subarray(0, STEP.length - 3), [20, 1]), null);
  assert.equal(pbString(Buffer.from([0xff, 0xff, 0xff]), [1]), null);
  assert.equal(pbString(Buffer.alloc(0), [1]), null);
});

test("a repeated field is searched until the path resolves", () => {
  const two = msg(bytes(20, msg(bytes(3, "thinking only"))), bytes(20, msg(bytes(1, "回复"))));
  assert.equal(pbString(two, [20, 1]), "回复");
});
