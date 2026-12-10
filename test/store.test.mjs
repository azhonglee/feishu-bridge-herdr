import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore, emptyState } from "../lib/store.mjs";

test("load returns an empty state when there is no file", async () => {
  const dir = join(await mkdtemp(join(tmpdir(), "fb-")), "nested");
  assert.deepEqual(await createStore(dir).load(), emptyState());
});

test("save then load round-trips and leaves no temp files", async () => {
  const dir = join(await mkdtemp(join(tmpdir(), "fb-")), "nested");
  const store = createStore(dir);
  const state = { ...emptyState(), chat_id: "oc_1", terminals: { t1: { root_message_id: "om_r" } } };
  await store.save(state);
  assert.deepEqual(await store.load(), state);
  assert.deepEqual(await readdir(dir), ["state.json"]);
});

test("a corrupt file is an error, not a fresh start", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fb-"));
  await writeFile(join(dir, "state.json"), "{broken");
  await assert.rejects(createStore(dir).load());
});
