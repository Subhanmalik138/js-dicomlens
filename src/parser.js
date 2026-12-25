'use strict';
const { TRANSFER_SYNTAXES, LONG_VRS, STRING_VRS, tagString, lookup } = require('./dictionary');

class DicomError extends Error {
  constructor(message, offset) {
    super(offset !== undefined ? `${message} (at byte offset ${offset})` : message);
    this.name = 'DicomError';
    this.offset = offset;
  }
}

const UNDEFINED = 0xFFFFFFFF;
const MAX_DEPTH = 32;

function decodeValue(vr, buf, littleEndian = true) {
  if (!buf || buf.length === 0) return vr === 'SQ' ? [] : null;
  const le = littleEndian;
  const num = (size, fn) => {
    const out = [];
    for (let i = 0; i + size <= buf.length; i += size) out.push(fn(i));
    return out.length === 1 ? out[0] : out;
  };
  switch (vr) {
    case 'US': return num(2, (i) => le ? buf.readUInt16LE(i) : buf.readUInt16BE(i));
    case 'SS': return num(2, (i) => le ? buf.readInt16LE(i) : buf.readInt16BE(i));
    case 'UL': return num(4, (i) => le ? buf.readUInt32LE(i) : buf.readUInt32BE(i));
    case 'SL': return num(4, (i) => le ? buf.readInt32LE(i) : buf.readInt32BE(i));
    case 'FL': return num(4, (i) => le ? buf.readFloatLE(i) : buf.readFloatBE(i));
    case 'FD': return num(8, (i) => le ? buf.readDoubleLE(i) : buf.readDoubleBE(i));
    case 'AT': return num(4, (i) => tagString(
      le ? buf.readUInt16LE(i) : buf.readUInt16BE(i),
      le ? buf.readUInt16LE(i + 2) : buf.readUInt16BE(i + 2)));
    case 'OB': case 'OW': case 'OF': case 'UN':
      return { bytes: buf.length, hexPreview: buf.subarray(0, 16).toString('hex') };
    default:
      if (STRING_VRS.has(vr)) {
        const text = buf.toString('latin1').replace(/[\0 ]+$/, '');
        if (vr === 'IS') {
          const parts = text.split('\\').filter((s) => s.trim() !== '').map((s) => parseInt(s, 10));
          return parts.length <= 1 ? (parts[0] ?? null) : parts;
        }
        if (vr === 'DS') {
          const parts = text.split('\\').filter((s) => s.trim() !== '').map((s) => parseFloat(s));
          return parts.length <= 1 ? (parts[0] ?? null) : parts;
        }
        if (vr === 'PN') return parsePersonName(text);
        return text.includes('\\') ? text.split('\\') : text;
      }
      return { bytes: buf.length, hexPreview: buf.subarray(0, 16).toString('hex') };
  }
}

// PN: Family^Given^Middle^Prefix^Suffix, optionally =ideographic=phonetic.
function parsePersonName(text) {
  const groups = text.split('=');
  const parse = (g) => {
    const [family = '', given = '', middle = '', prefix = '', suffix = ''] = g.split('^');
    return { family, given, middle, prefix, suffix };
  };
  const out = { alphabetic: parse(groups[0]), raw: text };
  if (groups[1]) out.ideographic = parse(groups[1]);
  if (groups[2]) out.phonetic = parse(groups[2]);
  return out;
}

function isValidDate(da) {
  if (typeof da !== 'string' || !/^\d{8}$/.test(da)) return false;
  const y = +da.slice(0, 4), m = +da.slice(4, 6), d = +da.slice(6, 8);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}
function isValidTime(tm) {
  if (typeof tm !== 'string' || !/^\d{2}(\d{2}(\d{2}(\.\d{1,6})?)?)?$/.test(tm)) return false;
  const h = +tm.slice(0, 2);
  const mi = tm.length >= 4 ? +tm.slice(2, 4) : 0;
  const s = tm.length >= 6 ? +tm.slice(4, 6) : 0;
  return h <= 23 && mi <= 59 && s <= 60; // 60 = leap second
}
function isValidUid(uid) {
  if (typeof uid !== 'string' || uid.length === 0 || uid.length > 64) return false;
  if (!/^\d+(\.\d+)*$/.test(uid)) return false;
  return uid.split('.').every((c) => c === '0' || !c.startsWith('0'));
}

/**
 * Parse a DICOM Part 10 file. Returns { preamble, meta, dataset,
 * transferSyntax, transferSyntaxName, datasetOffset }.
 * Each element: { tag, group, element, name, vr, length, offset, valueOffset,
 *                 raw (Buffer|null), value (decoded), items? for SQ/encapsulated }
 */
function parseDicom(input, options = {}) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 132 || buf.toString('latin1', 128, 132) !== 'DICM') {
    if (!options.allowRawDataset) {
      throw new DicomError('missing 128-byte preamble + "DICM" magic: not a DICOM Part 10 file', 128);
    }
    const ts = TRANSFER_SYNTAXES[options.transferSyntax || '1.2.840.10008.1.2.1'];
    const dataset = readDataset(buf, 0, buf.length, ts, 0).elements;
    return { preamble: false, meta: [], dataset, transferSyntax: options.transferSyntax || '1.2.840.10008.1.2.1', transferSyntaxName: ts.name, datasetOffset: 0 };
  }
  // File Meta Information (group 0002) is always Explicit VR Little Endian.
  const metaTs = { explicit: true, littleEndian: true };
  const meta = [];
  let pos = 132;
  while (pos + 8 <= buf.length) {
    const group = buf.readUInt16LE(pos);
    if (group !== 0x0002) break;
    const { element, next } = readElement(buf, pos, buf.length, metaTs, 0);
    meta.push(element);
    pos = next;
  }
  const tsEl = meta.find((e) => e.tag === '(0002,0010)');
  const tsUid = tsEl && typeof tsEl.value === 'string' ? tsEl.value : '1.2.840.10008.1.2.1';
  const ts = TRANSFER_SYNTAXES[tsUid];
  if (!ts) throw new DicomError(`unsupported Transfer Syntax UID ${tsUid}`, tsEl ? tsEl.offset : pos);
  if (ts.deflated) throw new DicomError('deflated transfer syntax is not supported (dataset is zlib-compressed)', pos);
  const { elements } = readDataset(buf, pos, buf.length, ts, 0);
  return { preamble: true, meta, dataset: elements, transferSyntax: tsUid, transferSyntaxName: ts.name, datasetOffset: pos };
}

function readDataset(buf, start, end, ts, depth) {
  if (depth > MAX_DEPTH) throw new DicomError('sequence nesting too deep', start);
  const elements = [];
  let pos = start;
  while (pos < end) {
    if (end - pos < 8) throw new DicomError(`${end - pos} trailing byte(s) too short for a data element`, pos);
    const { element, next } = readElement(buf, pos, end, ts, depth);
    elements.push(element);
    pos = next;
  }
  return { elements, next: pos };
}

function readElement(buf, pos, end, ts, depth) {
  const le = ts.littleEndian;
  const u16 = (o) => le ? buf.readUInt16LE(o) : buf.readUInt16BE(o);
  const u32 = (o) => le ? buf.readUInt32LE(o) : buf.readUInt32BE(o);
  const group = u16(pos);
  const elemNum = u16(pos + 2);
  const tag = tagString(group, elemNum);
  const dict = lookup(group, elemNum);
  let vr, length, headerLen;
  if (group === 0xFFFE) { // Item / delimitation: always implicit-style header
    vr = 'UN'; length = u32(pos + 4); headerLen = 8;
  } else if (ts.explicit) {
    if (pos + 8 > end) throw new DicomError(`truncated explicit-VR header for ${tag}`, pos);
    vr = buf.toString('latin1', pos + 4, pos + 6);
    if (!/^[A-Z]{2}$/.test(vr)) throw new DicomError(`invalid VR "${vr}" for ${tag} (dataset may use a different transfer syntax)`, pos + 4);
    if (LONG_VRS.has(vr)) {
      if (pos + 12 > end) throw new DicomError(`truncated long-VR header for ${tag}`, pos);
      length = u32(pos + 8); headerLen = 12;
    } else {
      length = u16(pos + 6); headerLen = 8;
    }
  } else {
    vr = dict ? dict.vr : 'UN';
    length = u32(pos + 4); headerLen = 8;
  }
  const valueOffset = pos + headerLen;
  const base = { tag, group, element: elemNum, name: dict ? dict.name : null, vr, length, offset: pos, valueOffset };

  const isSequence = vr === 'SQ' || (group !== 0xFFFE && length === UNDEFINED);
  if (isSequence) {
    const { items, next } = readSequenceItems(buf, valueOffset, length, end, ts, depth, tag);
    return { element: { ...base, raw: null, value: null, items }, next };
  }
  if (length === UNDEFINED) throw new DicomError(`undefined length on non-sequence element ${tag}`, pos);
  if (valueOffset + length > end) {
    throw new DicomError(`${tag} declares ${length} value bytes but only ${end - valueOffset} remain`, pos);
  }
  const raw = buf.subarray(valueOffset, valueOffset + length);
  // Defined-length SQ values contain items; parse them too.
  if (vr === 'SQ') {
    const { items } = readSequenceItems(buf, valueOffset, length, valueOffset + length, ts, depth, tag);
    return { element: { ...base, raw: null, value: null, items }, next: valueOffset + length };
  }
  return { element: { ...base, raw, value: decodeValue(vr, raw, le) }, next: valueOffset + length };
}

function readSequenceItems(buf, start, length, end, ts, depth, ownerTag) {
  const le = ts.littleEndian;
  const u16 = (o) => le ? buf.readUInt16LE(o) : buf.readUInt16BE(o);
  const u32 = (o) => le ? buf.readUInt32LE(o) : buf.readUInt32BE(o);
  const limit = length === UNDEFINED ? end : start + length;
  const items = [];
  let pos = start;
  for (;;) {
    if (length !== UNDEFINED && pos >= limit) return { items, next: limit };
    if (pos + 8 > end) throw new DicomError(`unterminated sequence ${ownerTag}: ran out of data looking for an item`, pos);
    const group = u16(pos), elemNum = u16(pos + 2), itemLength = u32(pos + 4);
    if (group === 0xFFFE && elemNum === 0xE0DD) {
      if (length !== UNDEFINED) throw new DicomError(`sequence delimitation inside defined-length sequence ${ownerTag}`, pos);
      return { items, next: pos + 8 };
    }
    if (!(group === 0xFFFE && elemNum === 0xE000)) {
      throw new DicomError(`expected Item (FFFE,E000) inside ${ownerTag}, found ${tagString(group, elemNum)}`, pos);
    }
    const itemStart = pos + 8;
    if (itemLength === UNDEFINED) {
      // Dataset until Item Delimitation Item; for encapsulated pixel data the
      // fragments are opaque, so scan element-wise and fall back to raw scan.
      const scanned = scanUndefinedItem(buf, itemStart, end, ts, depth);
      items.push(scanned.item);
      pos = scanned.next;
    } else {
      if (itemStart + itemLength > end) throw new DicomError(`item in ${ownerTag} overruns end of data`, pos);
      let children = null;
      try { children = readDataset(buf, itemStart, itemStart + itemLength, ts, depth + 1).elements; }
      catch { children = null; } // encapsulated fragment: keep raw bytes
      items.push({ offset: pos, length: itemLength, elements: children, raw: children ? null : buf.subarray(itemStart, itemStart + itemLength) });
      pos = itemStart + itemLength;
    }
  }
}

function scanUndefinedItem(buf, start, end, ts, depth) {
  // Try element-wise parsing first (normal SQ item).
  const le = ts.littleEndian;
  const u16 = (o) => le ? buf.readUInt16LE(o) : buf.readUInt16BE(o);
  let pos = start;
  const elements = [];
  try {
    for (;;) {
      if (pos + 8 > end) throw new DicomError('unterminated item', pos);
      if (u16(pos) === 0xFFFE && u16(pos + 2) === 0xE00D) {
        return { item: { offset: start - 8, length: UNDEFINED, elements, raw: null }, next: pos + 8 };
      }
      const { element, next } = readElement(buf, pos, end, ts, depth + 1);
      elements.push(element);
      pos = next;
    }
  } catch (err) {
    if (elements.length > 0) throw err;
    // Opaque fragment: scan for the delimitation tag.
    const delim = le ? Buffer.from([0xFE, 0xFF, 0x0D, 0xE0, 0, 0, 0, 0]) : Buffer.from([0xFF, 0xFE, 0xE0, 0x0D, 0, 0, 0, 0]);
    const idx = buf.indexOf(delim, start);
    if (idx === -1 || idx + 8 > end) throw new DicomError('unterminated encapsulated item', start);
    return { item: { offset: start - 8, length: UNDEFINED, elements: null, raw: buf.subarray(start, idx) }, next: idx + 8 };
  }
}

function findElement(elements, tag) {
  return elements.find((e) => e.tag === tag) || null;
}
function getValue(elements, tag) {
  const el = findElement(elements, tag);
  return el ? el.value : undefined;
}

// JSON-safe view (drops raw Buffers, recurses into sequence items).
function elementToJSON(el) {
  const out = { tag: el.tag, name: el.name, vr: el.vr, length: el.length === UNDEFINED ? 'undefined' : el.length, offset: el.offset };
  if (el.items) {
    out.items = el.items.map((it) => it.elements
      ? { elements: it.elements.map(elementToJSON) }
      : { fragmentBytes: it.raw ? it.raw.length : 0 });
  } else {
    out.value = el.value;
  }
  return out;
}

module.exports = { parseDicom, decodeValue, parsePersonName, isValidDate, isValidTime, isValidUid, findElement, getValue, elementToJSON, DicomError, UNDEFINED };
