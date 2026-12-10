// Reads agy's last answer from its conversation record. Herdr's agy hook labels each terminal with
// its conversation id (herdr.agy_conversation); agy keeps each conversation in a SQLite database,
// ~/.gemini/antigravity-cli/conversations/<id>.db, one row per step. A reply step (type 15) holds the
// reply's text in protobuf field 20.1 and when it finished in 5.6.1 (seconds). This is agy's internal
// format, so anything unexpected gives null and the card falls back to the terminal.
import { pbNumber, pbString } from "./protobuf.mjs";
import { machineOf } from "./sessions.mjs";

const REPLY_STEP = 15;
const LABEL = "herdr.agy_conversation";
const BEFORE_MS = 120_000; // agy can report done some 30 s after the reply step is written
const AFTER_MS = 15_000;

// Python 3, run with the conversation id: prints the last step as JSON, with its bytes only when it
// is a reply. Python because it is on every machine and has sqlite3 built in.
export const AGY_SCRIPT = `import base64, json, os, sqlite3, sys
path = os.path.join(os.path.expanduser("~"), ".gemini", "antigravity-cli", "conversations", sys.argv[1] + ".db")
if not os.path.exists(path):
    print("{}")
    sys.exit()
db = sqlite3.connect("file:" + path + "?mode=ro", uri=True)
row = db.execute("select idx, step_type, step_payload from steps order by idx desc limit 1").fetchone()
if not row:
    print("{}")
    sys.exit()
payload = base64.b64encode(row[2] or b"").decode() if row[1] == ${REPLY_STEP} else None
print(json.dumps({"idx": row[0], "type": row[1], "payload": payload}))`;

export function agyAnswer(step, statusMs) {
  if (step?.type !== REPLY_STEP || typeof step.payload !== "string") return null;
  const buf = Buffer.from(step.payload, "base64");
  const text = pbString(buf, [20, 1])?.trim();
  const doneSec = pbNumber(buf, [5, 6, 1]) ?? pbNumber(buf, [5, 1, 1]);
  if (!text || doneSec == null) return null;
  const doneMs = doneSec * 1000;
  return doneMs >= statusMs - BEFORE_MS && doneMs <= statusMs + AFTER_MS ? text : null;
}

export async function readAgyAnswer(hc, address, statusMs) {
  const info = await hc.get(address);
  const id = info?.labels?.[LABEL];
  if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id)) return null;
  const out = await hc.exec(machineOf(address), ["python3", "-c", AGY_SCRIPT, id]);
  return agyAnswer(JSON.parse(out), statusMs);
}
