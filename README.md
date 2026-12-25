# DicomLens

A zero-dependency DICOM Part 10 parser, structural validator, and anonymizer
for Node.js — inspect medical-imaging files, gate them in CI, and strip
patient-identifying tags before sharing, without installing a PACS toolkit.

## Why

DICOM is the file format behind CT, MR, and X-ray imaging, and its binary
encoding is full of traps: three transfer syntaxes in common use, explicit vs
implicit value representations, undefined-length sequences, encapsulated
(compressed) pixel data, and even-length padding rules that differ per VR.
DicomLens implements the encoding layer from scratch (PS3.5) so every byte is
accounted for, then layers validation and a PS3.15-style de-identification
profile on top.

## Features

- **Parser** — 128-byte preamble + `DICM` magic, File Meta Information
  (group 0002), then the dataset in Explicit VR Little Endian, Implicit VR
  Little Endian (dictionary-driven VRs), or Explicit VR Big Endian.
  Sequences with defined or undefined length, item delimitation, and
  encapsulated pixel-data fragments are all handled. Errors carry byte
  offsets. Encapsulated transfer syntaxes (JPEG, JPEG 2000, RLE) parse at
  the element level; pixel decoding is out of scope.
- **Typed values** — strings split on `\` for multi-valued elements, `IS`/`DS`
  become numbers, `PN` person names split into
  family/given/middle/prefix/suffix (including ideographic/phonetic groups),
  `US/SS/UL/SL/FL/FD/AT` decode numerically.
- **Validator** — required-tag presence, meta/dataset SOP Instance UID match,
  meta group length, duplicate and out-of-order tags, dictionary VR mismatch,
  odd value lengths, UID/date/time syntax, and pixel-data geometry
  (rows × columns × samples × frames × bits) vs actual bytes.
- **Anonymizer** — PS3.15 Basic Profile actions (remove / empty / dummy /
  remap UID) over patient, study, institution, physician, and device tags;
  private tags removed; UIDs remapped deterministically under the `2.25`
  UUID arc so cross-references stay consistent across a study;
  `(0012,0062) PatientIdentityRemoved = YES` stamped on output.
- **Writer + synthetic builder** — encode datasets back to valid Part 10
  files (meta group length recomputed, correct padding per VR) and generate
  a deterministic sample CT slice for demos and tests.

> The anonymizer is a teaching-grade profile, not a clinical
> de-identification guarantee: burned-in pixel annotations and free text in
> tags outside the profile still need human review before real data is shared.

## Usage

```bash
node src/cli.js demo                       # synthetic CT slice: inspect + anonymize
node src/cli.js info scan.dcm              # patient / study / geometry summary
node src/cli.js tags scan.dcm              # full element dump, sequences nested
node src/cli.js check scan.dcm             # structural validation (CI gate)
node src/cli.js anonymize scan.dcm out.dcm # strip PHI, prints every action
cat scan.dcm | node src/cli.js info - --json
```

Every command accepts `--json`. Exit codes: `0` ok, `1` validation errors,
`2` usage error / unreadable / not a DICOM file — so `check` drops straight
into a pipeline.

As a library:

```js
const { parseDicom, getValue, validate, anonymize } = require('./src');

const parsed = parseDicom(require('node:fs').readFileSync('scan.dcm'));
console.log(getValue(parsed.dataset, '(0008,0060)')); // "CT"
console.log(validate(parsed));                        // [] when clean
const { buffer, actions } = anonymize(parsed, { salt: 'study-42' });
```

## Design decisions

1. **Parse to elements, not a DOM.** The parser returns a flat element list
   (sequences carry nested `items`) with raw bytes, offsets, and decoded
   values side by side. That keeps unknown and private tags lossless and
   makes the validator's job — pointing at exact bytes — trivial.
2. **Deterministic UID remapping.** Hashing the original UID (SHA-256) into
   the `2.25` arc means the same study anonymized file-by-file still links
   together, with no mapping table to leak. An optional salt separates
   projects.
3. **Writer always emits Explicit VR Little Endian.** Anonymized output is
   normalized to the most widely supported syntax instead of preserving
   implicit/big-endian encodings, and the meta group is regenerated so
   Media Storage SOP Instance UID can never disagree with the dataset.
4. **No dependencies.** Only `node:crypto`, `node:fs`, and `node:test`.
   DICOM parsing is exactly the kind of byte-level work that should not need
   a supply chain.

## Tests

```bash
npm test        # node --test tests/
```

21 tests cover explicit/implicit round-trips, undefined-length sequences,
encapsulated fragments, truncation offsets, DA/TM/UID rules, validator
findings, anonymization consistency, and the CLI end to end (including
stdin and exit codes).

## Tech stack

Node.js ≥ 18, CommonJS, `node:test`. No runtime dependencies.
