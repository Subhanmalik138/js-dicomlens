'use strict';
const { LONG_VRS, STRING_VRS, lookup } = require('./dictionary');

// Encode one element. `el`: { group, element, vr, value | raw | items } where
// items is an array of element-arrays (sequence) or Buffers (fragments).
// Values are padded to even length: NUL for UI, space for other strings,
// NUL for binary (PS3.5 §6.2).
function encodeValue(vr, value) {
  if (Buffer.isBuffer(value)) return pad(vr, value);
  if (value === null || value === undefined) return Buffer.alloc(0);
  const nums = Array.isArray(value) ? value : [value];
  switch (vr) {
    case 'US': case 'SS': {
      const b = Buffer.alloc(nums.length * 2);
      nums.forEach((n, i) => vr === 'US' ? b.writeUInt16LE(n, i * 2) : b.writeInt16LE(n, i * 2));
      return b;
    }
    case 'UL': case 'SL': {
      const b = Buffer.alloc(nums.length * 4);
      nums.forEach((n, i) => vr === 'UL' ? b.writeUInt32LE(n >>> 0, i * 4) : b.writeInt32LE(n, i * 4));
      return b;
    }
    case 'FL': { const b = Buffer.alloc(nums.length * 4); nums.forEach((n, i) => b.writeFloatLE(n, i * 4)); return b; }
    case 'FD': { const b = Buffer.alloc(nums.length * 8); nums.forEach((n, i) => b.writeDoubleLE(n, i * 8)); return b; }
    case 'AT': {
      const b = Buffer.alloc(nums.length * 4);
      nums.forEach((t, i) => {
        const m = /^\(([0-9A-Fa-f]{4}),([0-9A-Fa-f]{4})\)$/.exec(String(t));
        if (!m) throw new Error(`invalid AT value ${t}`);
        b.writeUInt16LE(parseInt(m[1], 16), i * 4);
        b.writeUInt16LE(parseInt(m[2], 16), i * 4 + 2);
      });
      return b;
    }
    default: {
      if (STRING_VRS.has(vr)) {
        const text = nums.map((v) => (v && typeof v === 'object' && v.raw !== undefined) ? v.raw : String(v)).join('\\');
        return pad(vr, Buffer.from(text, 'latin1'));
      }
      throw new Error(`cannot encode value for VR ${vr}; pass a Buffer as raw`);
    }
  }
}
function pad(vr, buf) {
  if (buf.length % 2 === 0) return buf;
  return Buffer.concat([buf, Buffer.from([vr === 'UI' || !STRING_VRS.has(vr) ? 0x00 : 0x20])]);
}

function encodeElement(el, explicit = true) {
  const vr = el.vr || (lookup(el.group, el.element) || {}).vr || 'UN';
  let value;
  // Encapsulated (compressed) pixel data must use undefined length with a
  // sequence delimitation item (PS3.5 Annex A.4); sequences use defined length.
  const undefinedLength = el.undefinedLength || (el.items && vr !== 'SQ');
  if (el.items) {
    value = Buffer.concat([
      ...el.items.map((item) => {
        const body = Buffer.isBuffer(item) ? item : encodeDataset(item, explicit);
        const head = Buffer.alloc(8);
        head.writeUInt16LE(0xFFFE, 0); head.writeUInt16LE(0xE000, 2); head.writeUInt32LE(body.length, 4);
        return Buffer.concat([head, body]);
      }),
      ...(undefinedLength ? [Buffer.from([0xFE, 0xFF, 0xDD, 0xE0, 0, 0, 0, 0])] : []),
    ]);
  } else if (el.raw) {
    value = pad(vr, Buffer.from(el.raw));
  } else {
    value = encodeValue(vr, el.value);
  }
  const parts = [];
  const tagHead = Buffer.alloc(4);
  tagHead.writeUInt16LE(el.group, 0); tagHead.writeUInt16LE(el.element, 2);
  parts.push(tagHead);
  if (explicit && el.group !== 0xFFFE) {
    parts.push(Buffer.from(vr, 'latin1'));
    if (LONG_VRS.has(vr)) {
      const len = Buffer.alloc(6);
      len.writeUInt32LE(undefinedLength ? 0xFFFFFFFF : value.length, 2);
      parts.push(len);
    } else {
      if (value.length > 0xFFFF) throw new Error(`value for VR ${vr} is ${value.length} bytes; short-VR length field caps at 65535`);
      const len = Buffer.alloc(2);
      len.writeUInt16LE(value.length, 0);
      parts.push(len);
    }
  } else {
    const len = Buffer.alloc(4);
    len.writeUInt32LE(undefinedLength ? 0xFFFFFFFF : value.length, 0);
    parts.push(len);
  }
  parts.push(value);
  return Buffer.concat(parts);
}

function encodeDataset(elements, explicit = true) {
  const sorted = [...elements].sort((a, b) => (a.group - b.group) || (a.element - b.element));
  return Buffer.concat(sorted.map((el) => encodeElement(el, explicit)));
}

/**
 * Assemble a complete Part 10 file: 128-byte preamble + DICM + File Meta
 * Information (group length recomputed) + dataset in the chosen syntax.
 */
function buildDicom({ dataset, transferSyntax = '1.2.840.10008.1.2.1', mediaStorageSOPClassUID, mediaStorageSOPInstanceUID, implementationClassUID = '1.2.826.0.1.3680043.9.7433.1', implementationVersionName = 'DICOMLENS_1' }) {
  const explicit = transferSyntax !== '1.2.840.10008.1.2';
  const metaRest = [
    { group: 0x0002, element: 0x0001, vr: 'OB', raw: Buffer.from([0, 1]) },
    ...(mediaStorageSOPClassUID ? [{ group: 0x0002, element: 0x0002, vr: 'UI', value: mediaStorageSOPClassUID }] : []),
    ...(mediaStorageSOPInstanceUID ? [{ group: 0x0002, element: 0x0003, vr: 'UI', value: mediaStorageSOPInstanceUID }] : []),
    { group: 0x0002, element: 0x0010, vr: 'UI', value: transferSyntax },
    { group: 0x0002, element: 0x0012, vr: 'UI', value: implementationClassUID },
    { group: 0x0002, element: 0x0013, vr: 'SH', value: implementationVersionName },
  ];
  const metaRestBytes = encodeDataset(metaRest, true);
  const groupLength = encodeElement({ group: 0x0002, element: 0x0000, vr: 'UL', value: metaRestBytes.length }, true);
  const preamble = Buffer.alloc(132);
  preamble.write('DICM', 128, 'latin1');
  return Buffer.concat([preamble, groupLength, metaRestBytes, encodeDataset(dataset, explicit)]);
}

// Deterministic synthetic CT slice used by the demo, examples, and tests.
// Contains deliberately identifying values so anonymization is visible.
function buildSampleDicom(overrides = {}) {
  const rows = overrides.rows ?? 4;
  const columns = overrides.columns ?? 5;
  const pixels = Buffer.alloc(rows * columns * 2);
  for (let i = 0; i < rows * columns; i++) pixels.writeUInt16LE(1000 + i * 37, i * 2);
  const sopInstance = overrides.sopInstanceUID ?? '1.2.826.0.1.3680043.9.7433.2.1';
  const dataset = [
    { group: 0x0008, element: 0x0005, vr: 'CS', value: 'ISO_IR 100' },
    { group: 0x0008, element: 0x0008, vr: 'CS', value: ['ORIGINAL', 'PRIMARY', 'AXIAL'] },
    { group: 0x0008, element: 0x0016, vr: 'UI', value: '1.2.840.10008.5.1.4.1.1.2' }, // CT Image Storage
    { group: 0x0008, element: 0x0018, vr: 'UI', value: sopInstance },
    { group: 0x0008, element: 0x0020, vr: 'DA', value: '20261220' },
    { group: 0x0008, element: 0x0030, vr: 'TM', value: '143015' },
    { group: 0x0008, element: 0x0050, vr: 'SH', value: 'ACC-998877' },
    { group: 0x0008, element: 0x0060, vr: 'CS', value: 'CT' },
    { group: 0x0008, element: 0x0070, vr: 'LO', value: 'Acme Imaging' },
    { group: 0x0008, element: 0x0080, vr: 'LO', value: 'City General Hospital' },
    { group: 0x0008, element: 0x0090, vr: 'PN', value: 'Khan^Ayesha^Dr' },
    { group: 0x0008, element: 0x1030, vr: 'LO', value: 'CT CHEST WITH CONTRAST' },
    { group: 0x0008, element: 0x103E, vr: 'LO', value: 'Axial 2.5mm' },
    { group: 0x0008, element: 0x1140, vr: 'SQ', items: [[
      { group: 0x0008, element: 0x1150, vr: 'UI', value: '1.2.840.10008.5.1.4.1.1.2' },
      { group: 0x0008, element: 0x1155, vr: 'UI', value: '1.2.826.0.1.3680043.9.7433.2.99' },
    ]] },
    { group: 0x0010, element: 0x0010, vr: 'PN', value: overrides.patientName ?? 'Malik^Subhan' },
    { group: 0x0010, element: 0x0020, vr: 'LO', value: 'MRN-123456' },
    { group: 0x0010, element: 0x0030, vr: 'DA', value: '20040115' },
    { group: 0x0010, element: 0x0040, vr: 'CS', value: 'M' },
    { group: 0x0010, element: 0x1010, vr: 'AS', value: '022Y' },
    { group: 0x0018, element: 0x0050, vr: 'DS', value: 2.5 },
    { group: 0x0018, element: 0x1000, vr: 'LO', value: 'SN-445566' },
    { group: 0x0018, element: 0x5100, vr: 'CS', value: 'HFS' },
    { group: 0x0020, element: 0x000D, vr: 'UI', value: '1.2.826.0.1.3680043.9.7433.3.1' },
    { group: 0x0020, element: 0x000E, vr: 'UI', value: '1.2.826.0.1.3680043.9.7433.3.2' },
    { group: 0x0020, element: 0x0010, vr: 'SH', value: 'STUDY-42' },
    { group: 0x0020, element: 0x0011, vr: 'IS', value: 3 },
    { group: 0x0020, element: 0x0013, vr: 'IS', value: 17 },
    { group: 0x0020, element: 0x0032, vr: 'DS', value: [-125.5, -90.25, 42.0] },
    { group: 0x0020, element: 0x0037, vr: 'DS', value: [1, 0, 0, 0, 1, 0] },
    { group: 0x0020, element: 0x0052, vr: 'UI', value: '1.2.826.0.1.3680043.9.7433.3.3' },
    { group: 0x0028, element: 0x0002, vr: 'US', value: 1 },
    { group: 0x0028, element: 0x0004, vr: 'CS', value: 'MONOCHROME2' },
    { group: 0x0028, element: 0x0010, vr: 'US', value: rows },
    { group: 0x0028, element: 0x0011, vr: 'US', value: columns },
    { group: 0x0028, element: 0x0030, vr: 'DS', value: [0.7, 0.7] },
    { group: 0x0028, element: 0x0100, vr: 'US', value: 16 },
    { group: 0x0028, element: 0x0101, vr: 'US', value: 12 },
    { group: 0x0028, element: 0x0102, vr: 'US', value: 11 },
    { group: 0x0028, element: 0x0103, vr: 'US', value: 0 },
    { group: 0x0028, element: 0x1050, vr: 'DS', value: 40 },
    { group: 0x0028, element: 0x1051, vr: 'DS', value: 400 },
    { group: 0x0028, element: 0x1052, vr: 'DS', value: -1024 },
    { group: 0x0028, element: 0x1053, vr: 'DS', value: 1 },
    { group: 0x0019, element: 0x0010, vr: 'LO', value: 'ACME_PRIVATE_CREATOR' },
    { group: 0x0019, element: 0x1001, vr: 'LO', value: 'internal scanner note' },
    { group: 0x7FE0, element: 0x0010, vr: 'OW', raw: pixels },
  ];
  return buildDicom({
    dataset,
    transferSyntax: overrides.transferSyntax,
    mediaStorageSOPClassUID: '1.2.840.10008.5.1.4.1.1.2',
    mediaStorageSOPInstanceUID: sopInstance,
  });
}

module.exports = { encodeValue, encodeElement, encodeDataset, buildDicom, buildSampleDicom };
