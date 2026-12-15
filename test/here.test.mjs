// test/here.test.mjs
// A bridge started with a machine name (start.sh --name) says which machine it is on.
import test from "node:test";
import assert from "node:assert/strict";
import { addressLabel, folderLabel } from "../lib/cards.mjs";
import { placeOf } from "../lib/commands.mjs";
import { chatName, shownAddress } from "../lib/here.mjs";

// Runs `body` as a bridge started with that name (null: with none).
function named(name, body) {
  const before = process.env.FEISHU_BRIDGE_MACHINE;
  if (name == null) delete process.env.FEISHU_BRIDGE_MACHINE;
  else process.env.FEISHU_BRIDGE_MACHINE = name;
  try {
    return body();
  } finally {
    if (before === undefined) delete process.env.FEISHU_BRIDGE_MACHINE;
    else process.env.FEISHU_BRIDGE_MACHINE = before;
  }
}

test("a named bridge writes its own terminals, folders and places as the computer that added the machine does", () => named("sgbox", () => {
  assert.equal(shownAddress("t7"), "sgbox/t7");
  assert.equal(addressLabel("t7"), "sgbox/t7");
  assert.equal(folderLabel("t7", "/home/me/x"), "sgbox ~/x");
  assert.equal(placeOf({ machine: null, folder: "~/x" }), "sgbox:~/x");
}));

test("a named bridge leaves another machine's terminals and places as they are", () => named("sgbox", () => {
  assert.equal(shownAddress("devbox/t7"), "devbox/t7");
  assert.equal(addressLabel("devbox/t7"), "devbox/t7");
  assert.equal(folderLabel("devbox/t7", "/srv/app"), "devbox /srv/app");
  assert.equal(placeOf({ machine: "devbox", folder: "~/x" }), "devbox:~/x");
}));

test("a named bridge's group carries the machine's name, so two bridges' groups can be told apart", () => named("sgbox", () => {
  assert.equal(chatName(), "Herdr Agents · sgbox");
}));

test("a bridge without a name is this computer: 本机, bare addresses and the plain group name", () => named(null, () => {
  assert.equal(shownAddress("t7"), "t7");
  assert.equal(addressLabel("t7"), "本机 t7");
  assert.equal(folderLabel("t7", "/Users/me/x"), "本机 ~/x");
  assert.equal(placeOf({ machine: null, folder: "~/x" }), "本机 ~/x");
  assert.equal(chatName(), "Herdr Agents");
}));
