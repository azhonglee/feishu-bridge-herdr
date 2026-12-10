// Builds protobuf bytes for tests.
export const varint = (n) => {
  const out = [];
  while (n >= 0x80) {
    out.push((n % 0x80) | 0x80);
    n = Math.floor(n / 0x80);
  }
  out.push(n);
  return Buffer.from(out);
};
const tag = (field, wire) => varint(field * 8 + wire);
export const int = (field, n) => Buffer.concat([tag(field, 0), varint(n)]);
export const bytes = (field, b) => {
  const buf = Buffer.isBuffer(b) ? b : Buffer.from(b);
  return Buffer.concat([tag(field, 2), varint(buf.length), buf]);
};
export const fixed64 = (field) => Buffer.concat([tag(field, 1), Buffer.alloc(8, 7)]);
export const fixed32 = (field) => Buffer.concat([tag(field, 5), Buffer.alloc(4, 7)]);
export const msg = (...parts) => Buffer.concat(parts);
