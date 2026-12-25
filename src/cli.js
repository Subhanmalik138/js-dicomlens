#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const { parseDicom, getValue, elementToJSON, DicomError } = require('./parser');
const { validate } = require('./validate');
const { anonymize } = require('./anonymize');
const { buildSampleDicom } = require('./writer');

const USAGE = `dicomlens — DICOM Part 10 parser, validator and anonymizer (zero dependencies)

Usage:
  dicomlens info      <file.dcm|-> [--json]     summary: patient, study, image geometry
  dicomlens tags      <file.dcm|-> [--json]     full element dump (sequences nested)
  dicomlens check     <file.dcm|-> [--json]     structural validation; exit 1 on errors
  dicomlens anonymize <in.dcm|-> <out.dcm> [--json] [--salt S] [--keep-private]
  dicomlens demo      [--json]                  build a synthetic CT slice and inspect it

Exit codes: 0 ok · 1 validation errors · 2 usage / unreadable / not DICOM`;

function readInput(path) {
  if (path === '-') return fs.readFileSync(0);
  return fs.readFileSync(path);
}

function summary(parsed, byteLength) {
  const d = parsed.dataset;
  const pn = getValue(d, '(0010,0010)');
  return {
    bytes: byteLength,
    transferSyntax: parsed.transferSyntax,
    transferSyntaxName: parsed.transferSyntaxName,
    modality: getValue(d, '(0008,0060)') ?? null,
    patientName: pn && typeof pn === 'object' ? pn.raw : (pn ?? null),
    patientID: getValue(d, '(0010,0020)') ?? null,
    patientBirthDate: getValue(d, '(0010,0030)') ?? null,
    patientSex: getValue(d, '(0010,0040)') ?? null,
    studyDate: getValue(d, '(0008,0020)') ?? null,
    studyDescription: getValue(d, '(0008,1030)') ?? null,
    seriesDescription: getValue(d, '(0008,103E)') ?? null,
    sopClassUID: getValue(d, '(0008,0016)') ?? null,
    sopInstanceUID: getValue(d, '(0008,0018)') ?? null,
    studyInstanceUID: getValue(d, '(0020,000D)') ?? null,
    seriesInstanceUID: getValue(d, '(0020,000E)') ?? null,
    rows: getValue(d, '(0028,0010)') ?? null,
    columns: getValue(d, '(0028,0011)') ?? null,
    bitsAllocated: getValue(d, '(0028,0100)') ?? null,
    bitsStored: getValue(d, '(0028,0101)') ?? null,
    samplesPerPixel: getValue(d, '(0028,0002)') ?? null,
    photometricInterpretation: getValue(d, '(0028,0004)') ?? null,
    windowCenter: getValue(d, '(0028,1050)') ?? null,
    windowWidth: getValue(d, '(0028,1051)') ?? null,
    elementCount: d.length,
    identityRemoved: getValue(d, '(0012,0062)') ?? null,
  };
}

function printSummary(s) {
  const rows = [
    ['Transfer syntax', `${s.transferSyntaxName} (${s.transferSyntax})`],
    ['Modality', s.modality],
    ['Patient', `${s.patientName ?? '—'}  ID ${s.patientID ?? '—'}  DOB ${s.patientBirthDate ?? '—'}  Sex ${s.patientSex ?? '—'}`],
    ['Study', `${s.studyDate ?? '—'}  ${s.studyDescription ?? ''}`],
    ['Series', s.seriesDescription],
    ['Image', s.rows ? `${s.columns}x${s.rows}, ${s.bitsStored}/${s.bitsAllocated} bits, ${s.samplesPerPixel} sample(s)/pixel, ${s.photometricInterpretation}` : 'no image geometry'],
    ['Window', s.windowCenter !== null ? `center ${s.windowCenter}, width ${s.windowWidth}` : null],
    ['SOP Instance UID', s.sopInstanceUID],
    ['Elements', `${s.elementCount} dataset elements, ${s.bytes} bytes`],
  ];
  for (const [k, v] of rows) if (v !== null && v !== undefined) console.log(`${k.padEnd(18)} ${v}`);
  if (s.identityRemoved) console.log(`${'Identity removed'.padEnd(18)} ${s.identityRemoved}`);
}

function printTags(elements, indent = '') {
  for (const el of elements) {
    const name = el.name || '(unknown)';
    if (el.items) {
      console.log(`${indent}${el.tag} ${el.vr} ${name}  [${el.items.length} item(s)]`);
      el.items.forEach((it, i) => {
        if (it.elements) { console.log(`${indent}  Item ${i + 1}:`); printTags(it.elements, indent + '    '); }
        else console.log(`${indent}  Fragment ${i + 1}: ${it.raw ? it.raw.length : 0} bytes`);
      });
    } else {
      let v = el.value;
      if (v && typeof v === 'object' && v.raw !== undefined) v = v.raw;
      else if (v && typeof v === 'object' && v.bytes !== undefined) v = `<${v.bytes} bytes>`;
      else if (Array.isArray(v)) v = v.join('\\');
      console.log(`${indent}${el.tag} ${el.vr} ${name} = ${v === null || v === undefined ? '(empty)' : v}`);
    }
  }
}

function main(argv) {
  const args = [...argv];
  const json = args.includes('--json');
  const keepPrivate = args.includes('--keep-private');
  let salt = '';
  const saltIdx = args.indexOf('--salt');
  if (saltIdx !== -1) { salt = args[saltIdx + 1] || ''; args.splice(saltIdx, 2); }
  const positional = args.filter((a) => !a.startsWith('--'));
  const [command, file, outFile] = positional;

  try {
    switch (command) {
      case 'demo': {
        const buf = buildSampleDicom();
        const parsed = parseDicom(buf);
        const issues = validate(parsed);
        const anon = anonymize(parsed);
        const anonSummary = summary(parseDicom(anon.buffer), anon.buffer.length);
        if (json) {
          console.log(JSON.stringify({ summary: summary(parsed, buf.length), issues, anonymized: anonSummary, actions: anon.actions }, null, 2));
        } else {
          console.log('== Synthetic CT slice ==');
          printSummary(summary(parsed, buf.length));
          console.log(`\nValidation: ${issues.length === 0 ? 'clean' : issues.length + ' issue(s)'}`);
          console.log(`\n== After anonymization (${anon.actions.length} actions) ==`);
          printSummary(anonSummary);
        }
        return 0;
      }
      case 'info': case 'tags': case 'check': {
        if (!file) { console.error(USAGE); return 2; }
        const buf = readInput(file);
        const parsed = parseDicom(buf);
        if (command === 'info') {
          const s = summary(parsed, buf.length);
          if (json) console.log(JSON.stringify(s, null, 2)); else printSummary(s);
          return 0;
        }
        if (command === 'tags') {
          if (json) console.log(JSON.stringify({ meta: parsed.meta.map(elementToJSON), dataset: parsed.dataset.map(elementToJSON) }, null, 2));
          else { console.log('-- File Meta Information --'); printTags(parsed.meta); console.log('-- Dataset --'); printTags(parsed.dataset); }
          return 0;
        }
        const issues = validate(parsed);
        const errors = issues.filter((i) => i.severity === 'error');
        if (json) console.log(JSON.stringify({ ok: errors.length === 0, issues }, null, 2));
        else if (issues.length === 0) console.log('OK: no structural issues');
        else for (const i of issues) console.log(`${i.severity.toUpperCase().padEnd(7)} [${i.code}] ${i.tag || ''} ${i.message}`);
        return errors.length ? 1 : 0;
      }
      case 'anonymize': {
        if (!file || !outFile) { console.error(USAGE); return 2; }
        const parsed = parseDicom(readInput(file));
        const result = anonymize(parsed, { salt, keepPrivate });
        fs.writeFileSync(outFile, result.buffer);
        if (json) console.log(JSON.stringify({ outFile, bytes: result.buffer.length, actions: result.actions, uidMap: result.uidMap }, null, 2));
        else {
          console.log(`wrote ${outFile} (${result.buffer.length} bytes), ${result.actions.length} de-identification action(s):`);
          for (const a of result.actions) console.log(`  ${a.path} ${a.name || ''}: ${a.action}`);
        }
        return 0;
      }
      default:
        console.error(USAGE);
        return 2;
    }
  } catch (err) {
    if (err instanceof DicomError || err.code === 'ENOENT') {
      console.error(`error: ${err.message}`);
      return 2;
    }
    throw err;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { main, summary };
