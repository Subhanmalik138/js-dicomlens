'use strict';
const { lookup, isPrivate } = require('./dictionary');
const { getValue, findElement, isValidDate, isValidTime, isValidUid, UNDEFINED } = require('./parser');

// Structural validation: the checks a PACS ingest gate or CI step would run
// before accepting a file. Each issue: { severity: 'error'|'warning', code, tag, message }.
function validate(parsed) {
  const issues = [];
  const err = (code, tag, message) => issues.push({ severity: 'error', code, tag, message });
  const warn = (code, tag, message) => issues.push({ severity: 'warning', code, tag, message });

  if (!parsed.preamble) warn('NO_PREAMBLE', null, 'no Part 10 preamble/DICM magic (raw dataset)');
  const metaTs = getValue(parsed.meta, '(0002,0010)');
  if (parsed.preamble && !metaTs) err('META_NO_TS', '(0002,0010)', 'File Meta Information has no TransferSyntaxUID');
  const metaSop = getValue(parsed.meta, '(0002,0003)');
  const dsSop = getValue(parsed.dataset, '(0008,0018)');
  if (metaSop && dsSop && metaSop !== dsSop) {
    err('SOP_MISMATCH', '(0002,0003)', `MediaStorageSOPInstanceUID ${metaSop} != SOPInstanceUID ${dsSop}`);
  }
  const gl = findElement(parsed.meta, '(0002,0000)');
  if (gl && parsed.datasetOffset) {
    const expected = parsed.datasetOffset - (gl.valueOffset + gl.length);
    if (gl.value !== expected) err('META_GROUP_LENGTH', '(0002,0000)', `group length ${gl.value} != actual meta size ${expected}`);
  }

  const required = [
    ['(0008,0016)', 'SOPClassUID'], ['(0008,0018)', 'SOPInstanceUID'],
    ['(0008,0060)', 'Modality'], ['(0010,0010)', 'PatientName'],
    ['(0010,0020)', 'PatientID'], ['(0020,000D)', 'StudyInstanceUID'],
    ['(0020,000E)', 'SeriesInstanceUID'],
  ];
  for (const [tag, name] of required) {
    const el = findElement(parsed.dataset, tag);
    if (!el) err('MISSING_REQUIRED', tag, `required element ${name} ${tag} is missing`);
    else if (el.value === null || el.value === '') warn('EMPTY_REQUIRED', tag, `${name} ${tag} is present but empty`);
  }

  const seen = new Set();
  let prev = -1;
  const walk = (elements, path) => {
    for (const el of elements) {
      const here = path ? `${path} > ${el.tag}` : el.tag;
      if (!path) {
        if (seen.has(el.tag)) err('DUPLICATE_TAG', el.tag, `tag ${el.tag} appears more than once`);
        seen.add(el.tag);
        const key = (el.group << 16) | el.element;
        if (key < prev) warn('TAG_ORDER', el.tag, `tag ${el.tag} is out of ascending order`);
        prev = Math.max(prev, key);
      }
      const dict = lookup(el.group, el.element);
      if (dict && parsed.transferSyntax !== '1.2.840.10008.1.2' && el.vr !== dict.vr
          && !(el.tag === '(7FE0,0010)' && (el.vr === 'OB' || el.vr === 'OW'))) {
        warn('VR_MISMATCH', el.tag, `${here} has VR ${el.vr}, dictionary says ${dict.vr} (${dict.name})`);
      }
      if (el.length !== UNDEFINED && el.length % 2 === 1) {
        err('ODD_LENGTH', el.tag, `${here} has odd value length ${el.length}; DICOM values are even-length padded`);
      }
      if (el.vr === 'UI' && typeof el.value === 'string' && el.value && !isValidUid(el.value)) {
        err('BAD_UID', el.tag, `${here} value "${el.value}" is not a valid UID`);
      }
      if (el.vr === 'DA' && typeof el.value === 'string' && el.value && !isValidDate(el.value)) {
        err('BAD_DATE', el.tag, `${here} value "${el.value}" is not a valid DA (YYYYMMDD)`);
      }
      if (el.vr === 'TM' && typeof el.value === 'string' && el.value && !isValidTime(el.value)) {
        err('BAD_TIME', el.tag, `${here} value "${el.value}" is not a valid TM`);
      }
      if (el.vr === 'CS' && typeof el.value === 'string' && el.value.length > 16) {
        warn('CS_TOO_LONG', el.tag, `${here} CS value exceeds 16 characters`);
      }
      if (el.vr === 'PN' && el.value && typeof el.value === 'object' && el.value.raw.length > 64) {
        warn('PN_TOO_LONG', el.tag, `${here} PN value exceeds 64 characters per component group`);
      }
      if (isPrivate(el.group) && el.element === 0x0010) {
        // private creator element: fine
      } else if (isPrivate(el.group) && (el.element & 0xFF00) !== 0 && el.element < 0x1000) {
        warn('PRIVATE_TAG', el.tag, `${here} is a private element`);
      }
      if (el.items) el.items.forEach((it, i) => { if (it.elements) walk(it.elements, `${here}[${i}]`); });
    }
  };
  walk(parsed.dataset, '');

  // Pixel data geometry: rows x columns x samples x frames x bytes-per-sample.
  const rows = getValue(parsed.dataset, '(0028,0010)');
  const cols = getValue(parsed.dataset, '(0028,0011)');
  const bits = getValue(parsed.dataset, '(0028,0100)');
  const samples = getValue(parsed.dataset, '(0028,0002)') ?? 1;
  const frames = getValue(parsed.dataset, '(0028,0008)') ?? 1;
  const pixel = findElement(parsed.dataset, '(7FE0,0010)');
  if (pixel && rows && cols && bits) {
    if (pixel.items) {
      warn('ENCAPSULATED_PIXELS', '(7FE0,0010)', `pixel data is encapsulated in ${pixel.items.length} fragment(s); geometry not checked`);
    } else {
      const expected = rows * cols * samples * frames * Math.ceil(bits / 8);
      const actual = pixel.raw ? pixel.raw.length : pixel.length;
      if (actual < expected) err('PIXEL_DATA_SHORT', '(7FE0,0010)', `pixel data is ${actual} bytes, geometry needs ${expected} (${rows}x${cols}x${samples} samples x${frames} frame(s) x ${bits} bits)`);
      else if (actual > expected + 1) warn('PIXEL_DATA_LONG', '(7FE0,0010)', `pixel data is ${actual} bytes, geometry needs ${expected}`);
    }
  } else if (rows || cols) {
    warn('NO_PIXEL_DATA', '(7FE0,0010)', 'image geometry present but no PixelData element');
  }
  const bitsStored = getValue(parsed.dataset, '(0028,0101)');
  const highBit = getValue(parsed.dataset, '(0028,0102)');
  if (bits && bitsStored && bitsStored > bits) err('BITS_STORED', '(0028,0101)', `BitsStored ${bitsStored} exceeds BitsAllocated ${bits}`);
  if (bitsStored && highBit !== undefined && highBit !== bitsStored - 1) {
    warn('HIGH_BIT', '(0028,0102)', `HighBit ${highBit} != BitsStored-1 (${bitsStored - 1})`);
  }

  return issues;
}

module.exports = { validate };
