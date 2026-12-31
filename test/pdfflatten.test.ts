// A signed form keeps the values the signer did not touch, also when the program that filled them in
// left their appearances without a /Subtype (Acrobat does).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PDFDict, PDFDocument, PDFName, PDFStream } from '@cantoo/pdf-lib';
import { flattenForm } from '../web/pdfflatten.js';

const hasPdfText = (() => { try { execFileSync('pdftotext', ['-v'], { stdio: 'ignore' }); return true; } catch { return false; } })();

/** A form filled in by someone else: two text fields and a ticked box, their appearances without /Subtype and /Type. */
async function filledElsewhere(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const form = doc.getForm();
  for (const [name, value, y] of [['rate', 'RATE200', 600], ['name', 'OLDNAME', 560]] as const) {
    const t = form.createTextField(name);
    t.setText(value);
    t.addToPage(page, { x: 72, y, width: 200, height: 20 });
  }
  const box = form.createCheckBox('agree');
  box.addToPage(page, { x: 72, y: 520, width: 14, height: 14 });
  box.check();
  form.updateFieldAppearances();
  for (const field of form.getFields()) for (const w of field.acroField.getWidgets()) {
    const normal = doc.context.lookup(w.getNormalAppearance());
    const streams = normal instanceof PDFDict ? normal.values().map((r) => doc.context.lookup(r)) : [normal];
    for (const s of streams) { assert.ok(s instanceof PDFStream); s.dict.delete(PDFName.of('Subtype')); s.dict.delete(PDFName.of('Type')); }
  }
  return doc.save();
}

test('flattening keeps the fields the signer did not touch, whoever filled them in', async () => {
  const doc = await PDFDocument.load(await filledElsewhere());
  doc.getForm().getTextField('name').setText('NEWNAME');
  flattenForm(doc);
  const bytes = await doc.save();

  const out = await PDFDocument.load(bytes);
  assert.equal(out.getForm().getFields().length, 0, 'the form is flat');
  const drawings = out.getPage(0).node.Resources()!.lookup(PDFName.of('XObject'), PDFDict).values().map((r) => out.context.lookup(r) as PDFStream);
  assert.equal(drawings.length, 3);
  for (const d of drawings) assert.equal(d.dict.get(PDFName.of('Subtype')), PDFName.of('Form'), 'every drawing says what it is');

  if (!hasPdfText) return;
  const dir = mkdtempSync(join(tmpdir(), 'adocs-flat-'));
  try {
    writeFileSync(join(dir, 'signed.pdf'), bytes);
    const text = execFileSync('pdftotext', [join(dir, 'signed.pdf'), '-'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    assert.match(text, /RATE200/, 'the untouched value is still read');
    assert.match(text, /NEWNAME/);
    assert.doesNotMatch(text, /OLDNAME/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
