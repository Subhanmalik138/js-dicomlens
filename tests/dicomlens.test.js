'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  parseDicom, getValue, findElement, isValidDate, isValidTime, isValidUid,
  parsePersonName, DicomError,
} = require('../src/parser');
const { buildDicom, buildSampleDicom, encodeElement } = require('../src/writer');
const { anonymize, remapUid } = require('../src/anonymize');
const { validate } = require('../src/validate');

test('sample file parses with meta and dataset', () => {
  const p = parseDicom(buildSampleDicom());
  assert.equal(p.preamble, true);
  assert.equal(p.transferSyntax, '1.2.840.10008.1.2.1');
  assert.equal(getValue(p.dataset, '(0008,0060)'), 'CT');
  assert.equal(getValue(p.dataset, '(0028,0010)'), 4);
  assert.equal(getValue(p.dataset, '(0028,0011)'), 5);
  assert.equal(getValue(p.meta, '(0002,0010)'), '1.2.840.10008.1.2.1');
});

test('multi-valued CS and DS decode to arrays', () => {
  const p = parseDicom(buildSampleDicom());
  assert.deepEqual(getValue(p.dataset, '(0008,0008)'), ['ORIGINAL', 'PRIMARY', 'AXIAL']);
  assert.deepEqual(getValue(p.dataset, '(0020,0032)'), [-125.5, -90.25, 42]);
  assert.deepEqual(getValue(p.dataset, '(0028,0030)'), [0.7, 0.7]);
});

test('PN components are split', () => {
  const p = parseDicom(buildSampleDicom());
  const pn = getValue(p.dataset, '(0010,0010)');
  assert.equal(pn.alphabetic.family, 'Malik');
  assert.equal(pn.alphabetic.given, 'Subhan');
  const full = parsePersonName('Yamada^Tarou=山田^太郎=やまだ^たろう');
  assert.equal(full.ideographic.family, '山田');
  assert.equal(full.phonetic.given, 'たろう');
});

test('implicit VR little endian round-trips via dictionary VRs', () => {
  const p = parseDicom(buildSampleDicom({ transferSyntax: '1.2.840.10008.1.2' }));
  assert.equal(p.transferSyntaxName, 'Implicit VR Little Endian');
  assert.equal(getValue(p.dataset, '(0008,0060)'), 'CT');
  assert.equal(getValue(p.dataset, '(0028,0100)'), 16);
  assert.equal(getValue(p.dataset, '(0010,0010)').raw, 'Malik^Subhan');
});

test('sequence items parse with nested elements', () => {
  const p = parseDicom(buildSampleDicom());
  const seq = findElement(p.dataset, '(0008,1140)');
  assert.equal(seq.items.length, 1);
  assert.equal(getValue(seq.items[0].elements, '(0008,1155)'), '1.2.826.0.1.3680043.9.7433.2.99');
});

test('undefined-length sequence and item delimiters parse', () => {
  const itemBody = Buffer.concat([
    encodeElement({ group: 0x0008, element: 0x1150, vr: 'UI', value: '1.2.3' }, true),
  ]);
  const itemHead = Buffer.alloc(8);
  itemHead.writeUInt16LE(0xFFFE, 0); itemHead.writeUInt16LE(0xE000, 2); itemHead.writeUInt32LE(0xFFFFFFFF, 4);
  const itemDelim = Buffer.from([0xFE, 0xFF, 0x0D, 0xE0, 0, 0, 0, 0]);
  const seqDelim = Buffer.from([0xFE, 0xFF, 0xDD, 0xE0, 0, 0, 0, 0]);
  const seqHead = Buffer.alloc(12);
  seqHead.writeUInt16LE(0x0008, 0); seqHead.writeUInt16LE(0x1140, 2);
  seqHead.write('SQ', 4, 'latin1'); seqHead.writeUInt32LE(0xFFFFFFFF, 8);
  const buf = buildDicom({
    dataset: [
      { group: 0x0008, element: 0x0016, vr: 'UI', value: '1.2.840.10008.5.1.4.1.1.2' },
      { group: 0x0008, element: 0x0018, vr: 'UI', value: '1.2.3.4' },
    ],
  });
  const withSeq = Buffer.concat([buf, seqHead, itemHead, itemBody, itemDelim, seqDelim]);
  const p = parseDicom(withSeq);
  const seq = findElement(p.dataset, '(0008,1140)');
  assert.equal(getValue(seq.items[0].elements, '(0008,1150)'), '1.2.3');
});

test('encapsulated pixel data fragments are kept raw', () => {
  const frag = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 1, 2, 3, 4]);
  const buf = buildDicom({
    transferSyntax: '1.2.840.10008.1.2.4.50',
    dataset: [
      { group: 0x0008, element: 0x0016, vr: 'UI', value: '1.2.840.10008.5.1.4.1.1.2' },
      { group: 0x0008, element: 0x0018, vr: 'UI', value: '1.2.3.4' },
      { group: 0x0028, element: 0x0010, vr: 'US', value: 2 },
      { group: 0x0028, element: 0x0011, vr: 'US', value: 2 },
      { group: 0x0028, element: 0x0100, vr: 'US', value: 8 },
      { group: 0x7FE0, element: 0x0010, vr: 'OB', items: [Buffer.alloc(0), frag] },
    ],
  });
  const p = parseDicom(buf);
  const pixel = findElement(p.dataset, '(7FE0,0010)');
  assert.equal(pixel.items.length, 2);
  assert.equal(pixel.items[1].raw.length, 8);
  assert.ok(validate(p).some((i) => i.code === 'ENCAPSULATED_PIXELS'));
});

test('missing DICM magic is rejected with offset', () => {
  assert.throws(() => parseDicom(Buffer.from('not dicom at all, just text padding........')),
    (e) => e instanceof DicomError && e.offset === 128);
});

test('truncated element reports its offset', () => {
  const buf = buildSampleDicom();
  const cut = buf.subarray(0, buf.length - 10);
  assert.throws(() => parseDicom(cut), DicomError);
});

test('unknown transfer syntax is rejected', () => {
  const buf = buildDicom({
    transferSyntax: '1.2.3.4.5.6',
    dataset: [{ group: 0x0008, element: 0x0060, vr: 'CS', value: 'CT' }],
  });
  assert.throws(() => parseDicom(buf), /unsupported Transfer Syntax/);
});

test('odd-length string values are space-padded, UI NUL-padded', () => {
  const cs = encodeElement({ group: 0x0008, element: 0x0060, vr: 'CS', value: 'MR' }, true);
  const ui = encodeElement({ group: 0x0008, element: 0x0018, vr: 'UI', value: '1.2.3' }, true);
  assert.equal(ui[ui.length - 1], 0);
  assert.equal(cs.length % 2, 0);
});

test('DA/TM/UID validation helpers', () => {
  assert.ok(isValidDate('20240229'));
  assert.ok(!isValidDate('20230229'));
  assert.ok(!isValidDate('20261301'));
  assert.ok(isValidTime('235960')); // leap second
  assert.ok(!isValidTime('246000'));
  assert.ok(isValidUid('1.2.840.10008.1.2.1'));
  assert.ok(!isValidUid('01.2.3'));
  assert.ok(!isValidUid('1.2.'));
  assert.ok(!isValidUid('1'.repeat(65)));
});

test('sample file validates clean', () => {
  assert.deepEqual(validate(parseDicom(buildSampleDicom())), []);
});

test('validator catches short pixel data', () => {
  const buf = buildDicom({
    dataset: [
      { group: 0x0008, element: 0x0016, vr: 'UI', value: '1.2.840.10008.5.1.4.1.1.2' },
      { group: 0x0008, element: 0x0018, vr: 'UI', value: '1.2.3.4' },
      { group: 0x0008, element: 0x0060, vr: 'CS', value: 'CT' },
      { group: 0x0010, element: 0x0010, vr: 'PN', value: 'Doe^John' },
      { group: 0x0010, element: 0x0020, vr: 'LO', value: 'ID1' },
      { group: 0x0020, element: 0x000D, vr: 'UI', value: '1.2.3.5' },
      { group: 0x0020, element: 0x000E, vr: 'UI', value: '1.2.3.6' },
      { group: 0x0028, element: 0x0010, vr: 'US', value: 10 },
      { group: 0x0028, element: 0x0011, vr: 'US', value: 10 },
      { group: 0x0028, element: 0x0100, vr: 'US', value: 16 },
      { group: 0x7FE0, element: 0x0010, vr: 'OW', raw: Buffer.alloc(20) },
    ],
  });
  const issues = validate(parseDicom(buf));
  assert.ok(issues.some((i) => i.code === 'PIXEL_DATA_SHORT' && i.severity === 'error'));
});

test('validator catches missing required tags and bad dates', () => {
  const buf = buildDicom({
    dataset: [
      { group: 0x0008, element: 0x0020, vr: 'DA', value: '20260230' },
      { group: 0x0010, element: 0x0030, vr: 'DA', value: '15-01-2004' },
    ],
  });
  const codes = validate(parseDicom(buf)).map((i) => i.code);
  assert.ok(codes.includes('MISSING_REQUIRED'));
  assert.equal(codes.filter((c) => c === 'BAD_DATE').length, 2);
});

test('anonymize removes PHI, private tags, and stamps identity-removed', () => {
  const { buffer, actions } = anonymize(parseDicom(buildSampleDicom()));
  const p = parseDicom(buffer);
  assert.equal(getValue(p.dataset, '(0010,0010)').raw, 'ANONYMOUS');
  assert.equal(getValue(p.dataset, '(0010,0020)'), 'ANON-0000');
  assert.equal(getValue(p.dataset, '(0010,0030)'), null);
  assert.equal(getValue(p.dataset, '(0008,0080)'), undefined);
  assert.equal(getValue(p.dataset, '(0012,0062)'), 'YES');
  assert.ok(!p.dataset.some((e) => e.group === 0x0019));
  assert.ok(actions.length >= 15);
  assert.deepEqual(validate(p), []);
});

test('anonymize remaps UIDs deterministically and consistently', () => {
  const a = anonymize(parseDicom(buildSampleDicom()));
  const b = anonymize(parseDicom(buildSampleDicom()));
  assert.deepEqual(a.uidMap, b.uidMap);
  const p = parseDicom(a.buffer);
  assert.equal(getValue(p.dataset, '(0008,0018)'), a.uidMap['1.2.826.0.1.3680043.9.7433.2.1']);
  assert.equal(getValue(p.meta, '(0002,0003)'), getValue(p.dataset, '(0008,0018)'));
  const seq = findElement(p.dataset, '(0008,1140)');
  assert.ok(getValue(seq.items[0].elements, '(0008,1155)').startsWith('2.25.'));
  // SOP Class UID is not an identifier and must survive.
  assert.equal(getValue(p.dataset, '(0008,0016)'), '1.2.840.10008.5.1.4.1.1.2');
});

test('remapUid honours salt and stays a valid UID', () => {
  assert.notEqual(remapUid('1.2.3', 'a'), remapUid('1.2.3', 'b'));
  assert.ok(isValidUid(remapUid('1.2.3')));
});

test('keepPrivate preserves private tags', () => {
  const { buffer } = anonymize(parseDicom(buildSampleDicom()), { keepPrivate: true });
  assert.ok(parseDicom(buffer).dataset.some((e) => e.group === 0x0019));
});

test('CLI demo, info, check, anonymize end to end', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dicomlens-'));
  const cli = path.join(__dirname, '..', 'src', 'cli.js');
  const demo = execFileSync(process.execPath, [cli, 'demo', '--json'], { encoding: 'utf8' });
  assert.equal(JSON.parse(demo).summary.modality, 'CT');

  const inFile = path.join(dir, 'in.dcm');
  const outFile = path.join(dir, 'out.dcm');
  fs.writeFileSync(inFile, buildSampleDicom());
  const info = JSON.parse(execFileSync(process.execPath, [cli, 'info', inFile, '--json'], { encoding: 'utf8' }));
  assert.equal(info.patientName, 'Malik^Subhan');
  execFileSync(process.execPath, [cli, 'check', inFile], { encoding: 'utf8' }); // exit 0
  const anon = JSON.parse(execFileSync(process.execPath, [cli, 'anonymize', inFile, outFile, '--json'], { encoding: 'utf8' }));
  assert.ok(anon.actions.length > 0);
  const info2 = JSON.parse(execFileSync(process.execPath, [cli, 'info', outFile, '--json'], { encoding: 'utf8' }));
  assert.equal(info2.patientName, 'ANONYMOUS');
  // stdin path
  const viaStdin = execFileSync(process.execPath, [cli, 'info', '-', '--json'], { input: buildSampleDicom(), encoding: 'utf8' });
  assert.equal(JSON.parse(viaStdin).rows, 4);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('CLI check exits 1 on structural errors, 2 on non-DICOM', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dicomlens-'));
  const cli = path.join(__dirname, '..', 'src', 'cli.js');
  const bad = path.join(dir, 'bad.dcm');
  fs.writeFileSync(bad, buildDicom({ dataset: [{ group: 0x0008, element: 0x0060, vr: 'CS', value: 'CT' }] }));
  assert.throws(() => execFileSync(process.execPath, [cli, 'check', bad], { encoding: 'utf8' }),
    (e) => e.status === 1);
  const junk = path.join(dir, 'junk.bin');
  fs.writeFileSync(junk, 'hello');
  assert.throws(() => execFileSync(process.execPath, [cli, 'info', junk], { encoding: 'utf8' }),
    (e) => e.status === 2);
  fs.rmSync(dir, { recursive: true, force: true });
});
