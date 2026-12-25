'use strict';
const crypto = require('node:crypto');
const { isPrivate } = require('./dictionary');
const { buildDicom } = require('./writer');

// De-identification profile modelled on DICOM PS3.15 Annex E (Basic
// Application Level Confidentiality Profile), reduced to the tags this
// tool knows. Actions: X = remove, Z = replace with empty/dummy,
// D = replace with a dummy value, U = replace UID with a remapped UID.
// This is a teaching-grade profile, not a clinical de-identification
// guarantee: burned-in pixel annotations and free text elsewhere in a
// real file still need human review.
const PROFILE = {
  '(0008,0012)': 'X', '(0008,0013)': 'X', // InstanceCreationDate/Time
  '(0008,0018)': 'U', // SOPInstanceUID
  '(0008,0020)': 'Z', '(0008,0021)': 'Z', '(0008,0022)': 'Z', '(0008,0023)': 'Z',
  '(0008,0030)': 'Z', '(0008,0031)': 'Z',
  '(0008,0050)': 'Z', // AccessionNumber
  '(0008,0080)': 'X', '(0008,0081)': 'X', // Institution
  '(0008,0090)': 'Z', '(0008,1048)': 'X', '(0008,1050)': 'X',
  '(0008,1060)': 'X', '(0008,1070)': 'X',
  '(0008,1030)': 'D', '(0008,103E)': 'D',
  '(0008,1155)': 'U', // ReferencedSOPInstanceUID
  '(0010,0010)': 'D', // PatientName -> ANONYMOUS
  '(0010,0020)': 'D', // PatientID
  '(0010,0030)': 'Z', '(0010,0032)': 'Z',
  '(0010,1040)': 'X', '(0010,1060)': 'X', '(0010,1080)': 'X',
  '(0010,21B0)': 'X', '(0010,4000)': 'X',
  '(0018,1000)': 'X', // DeviceSerialNumber
  '(0020,000D)': 'U', '(0020,000E)': 'U', '(0020,0052)': 'U',
  '(0020,0010)': 'Z', // StudyID
  '(0040,1001)': 'Z', '(0040,1002)': 'X', '(0040,1004)': 'X',
};
const DUMMY = {
  '(0010,0010)': 'ANONYMOUS',
  '(0010,0020)': 'ANON-0000',
  '(0008,1030)': 'ANONYMIZED STUDY',
  '(0008,103E)': 'ANONYMIZED SERIES',
};

// Deterministic UID remapping under the 2.25 UUID arc: the same input UID
// always maps to the same output, so references stay consistent across a
// whole study without keeping a mapping table.
function remapUid(uid, salt = '') {
  const hash = crypto.createHash('sha256').update(salt + '|' + uid).digest();
  const decimal = BigInt('0x' + hash.subarray(0, 16).toString('hex')).toString(10);
  return `2.25.${decimal}`.slice(0, 64).replace(/\.$/, '');
}

function anonymizeElements(elements, ctx, path = '') {
  const out = [];
  for (const el of elements) {
    const here = path ? `${path} > ${el.tag}` : el.tag;
    if (isPrivate(el.group) && !ctx.keepPrivate) {
      ctx.actions.push({ tag: el.tag, name: el.name, action: 'removed (private tag)', path: here });
      continue;
    }
    const action = PROFILE[el.tag];
    if (action === 'X') {
      ctx.actions.push({ tag: el.tag, name: el.name, action: 'removed', path: here });
      continue;
    }
    if (el.items) {
      const items = el.items.map((it, i) => it.elements
        ? anonymizeElements(it.elements, ctx, `${here}[${i}]`)
        : it.raw);
      out.push({ group: el.group, element: el.element, vr: el.vr, items });
      continue;
    }
    if (action === 'Z') {
      ctx.actions.push({ tag: el.tag, name: el.name, action: 'emptied', path: here });
      out.push({ group: el.group, element: el.element, vr: el.vr, value: '' });
    } else if (action === 'D') {
      ctx.actions.push({ tag: el.tag, name: el.name, action: `replaced with "${DUMMY[el.tag]}"`, path: here });
      out.push({ group: el.group, element: el.element, vr: el.vr, value: DUMMY[el.tag] });
    } else if (action === 'U' && typeof el.value === 'string' && el.value) {
      const mapped = remapUid(el.value, ctx.salt);
      ctx.uidMap[el.value] = mapped;
      ctx.actions.push({ tag: el.tag, name: el.name, action: 'UID remapped', path: here });
      out.push({ group: el.group, element: el.element, vr: 'UI', value: mapped });
    } else if (el.raw) {
      out.push({ group: el.group, element: el.element, vr: el.vr, raw: el.raw });
    } else {
      out.push({ group: el.group, element: el.element, vr: el.vr, value: el.value });
    }
  }
  return out;
}

/**
 * Anonymize a parsed file. Returns { buffer, actions, uidMap }.
 * Output is always Explicit VR Little Endian with regenerated meta;
 * (0012,0062) PatientIdentityRemoved=YES and (0012,0063) are stamped.
 */
function anonymize(parsed, options = {}) {
  const ctx = { actions: [], uidMap: {}, salt: options.salt || '', keepPrivate: !!options.keepPrivate };
  let dataset = anonymizeElements(parsed.dataset, ctx);
  dataset = dataset.filter((e) => !(e.group === 0x0012 && (e.element === 0x0062 || e.element === 0x0063)));
  dataset.push(
    { group: 0x0012, element: 0x0062, vr: 'CS', value: 'YES' },
    { group: 0x0012, element: 0x0063, vr: 'LO', value: 'DicomLens PS3.15-basic profile' },
  );
  const sopClass = parsed.dataset.find((e) => e.tag === '(0008,0016)');
  const sopInstance = dataset.find((e) => e.group === 0x0008 && e.element === 0x0018);
  const buffer = buildDicom({
    dataset,
    transferSyntax: '1.2.840.10008.1.2.1',
    mediaStorageSOPClassUID: sopClass && typeof sopClass.value === 'string' ? sopClass.value : undefined,
    mediaStorageSOPInstanceUID: sopInstance ? sopInstance.value : undefined,
  });
  return { buffer, actions: ctx.actions, uidMap: ctx.uidMap };
}

module.exports = { anonymize, remapUid, PROFILE };
