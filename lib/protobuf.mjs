// Reads single fields out of protobuf bytes without a schema, by field-number path. No I/O.
// Enough for agy's conversation records; anything malformed gives null instead of throwing.

function varint(buf, i) {
  let value = 0;
  let scale = 1;
  for (let n = 0; n < 10; n++) {
    if (i >= buf.length) return null;
    const byte = buf[i++];
    value += (byte & 0x7f) * scale;
    if (byte < 0x80) return [value, i];
    scale *= 128;
  }
  return null;
}

// Every field of one message, or null when the bytes are not a well-formed message.
function fieldsOf(buf) {
  const fields = [];
  let i = 0;
  while (i < buf.length) {
    const key = varint(buf, i);
    if (!key) return null;
    i = key[1];
    const field = Math.floor(key[0] / 8);
    const wire = key[0] % 8;
    if (field === 0) return null;
    if (wire === 0) {
      const v = varint(buf, i);
      if (!v) return null;
      fields.push({ field, value: v[0] });
      i = v[1];
    } else if (wire === 2) {
      const len = varint(buf, i);
      if (!len || len[1] + len[0] > buf.length) return null;
      fields.push({ field, value: buf.subarray(len[1], len[1] + len[0]) });
      i = len[1] + len[0];
    } else if (wire === 1 || wire === 5) {
      i += wire === 1 ? 8 : 4;
      if (i > buf.length) return null;
    } else {
      return null; // groups, or not protobuf at all
    }
  }
  return fields;
}

// The first value at the path: a number for varints, bytes for everything length-delimited.
function find(buf, path) {
  const fields = fieldsOf(buf);
  if (!fields) return undefined;
  for (const { field, value } of fields) {
    if (field !== path[0]) continue;
    if (path.length === 1) return value;
    if (!Buffer.isBuffer(value)) continue;
    const found = find(value, path.slice(1));
    if (found !== undefined) return found;
  }
  return undefined;
}

export function pbString(buf, path) {
  const v = find(buf, path);
  return Buffer.isBuffer(v) ? v.toString("utf8") : null;
}

export function pbNumber(buf, path) {
  const v = find(buf, path);
  return typeof v === "number" ? v : null;
}
