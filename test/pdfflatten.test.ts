// A signed form shows what the form showed: the values the signer did not touch, also when the program that
// filled them in left their appearances without a /Subtype (Acrobat does), and not the fields that were hidden.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnnotationFlags, PDFDict, PDFDocument, PDFName, PDFStream } from '@cantoo/pdf-lib';
import { flattenForm } from '../web/pdfflatten.js';

const hasPdfText = (() => { try { execFileSync('pdftotext', ['-v'], { stdio: 'ignore' }); return true; } catch { return false; } })();

/** A form filled in by someone else: text fields (two of them not shown) and a ticked box, their appearances without /Subtype and /Type. */
async function filledElsewhere(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const form = doc.getForm();
  for (const [name, value, y] of [['rate', 'RATE200', 600], ['name', 'OLDNAME', 560], ['secret', 'HIDDENVALUE', 480], ['copy', 'PRINTONLY', 440]] as const) {
    const t = form.createTextField(name);
    t.setText(value);
    t.addToPage(page, { x: 72, y, width: 200, height: 20 });
  }
  const box = form.createCheckBox('agree');
  box.addToPage(page, { x: 72, y: 520, width: 14, height: 14 });
  box.check();
  form.updateFieldAppearances();
  form.getTextField('secret').acroField.getWidgets()[0].setFlagTo(AnnotationFlags.Hidden, true);
  form.getTextField('copy').acroField.getWidgets()[0].setFlagTo(AnnotationFlags.NoView, true);
  for (const field of form.getFields()) for (const w of field.acroField.getWidgets()) {
    const normal = doc.context.lookup(w.getNormalAppearance());
    const streams = normal instanceof PDFDict ? normal.values().map((r) => doc.context.lookup(r)) : [normal];
    for (const s of streams) { assert.ok(s instanceof PDFStream); s.dict.delete(PDFName.of('Subtype')); s.dict.delete(PDFName.of('Type')); }
  }
  // A picture of the page's own, under a name like those the library gives to flattened fields.
  const png = await doc.embedPng('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==');
  page.node.setXObject(PDFName.of('FlatWidgetLogo'), png.ref);
  return doc.save();
}

test('flattening keeps the fields the signer did not touch, whoever filled them in', async () => {
  const doc = await PDFDocument.load(await filledElsewhere());
  doc.getForm().getTextField('name').setText('NEWNAME');
  flattenForm(doc);
  const bytes = await doc.save();

  const out = await PDFDocument.load(bytes);
  assert.equal(out.getForm().getFields().length, 0, 'the form is flat');
  const drawings = out.getPage(0).node.Resources()!.lookup(PDFName.of('XObject'), PDFDict).entries().map(([name, r]) => [name.decodeText(), (out.context.lookup(r) as PDFStream).dict.get(PDFName.of('Subtype'))] as const);
  assert.equal(drawings.length, 6);
  for (const [name, subtype] of drawings) assert.equal(subtype, PDFName.of(name === 'FlatWidgetLogo' ? 'Image' : 'Form'), `${name} says what it is`);

  if (!hasPdfText) return;
  const dir = mkdtempSync(join(tmpdir(), 'adocs-flat-'));
  try {
    writeFileSync(join(dir, 'signed.pdf'), bytes);
    const text = execFileSync('pdftotext', [join(dir, 'signed.pdf'), '-'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    assert.match(text, /RATE200/, 'the untouched value is still read');
    assert.match(text, /NEWNAME/);
    assert.doesNotMatch(text, /OLDNAME/);
    assert.doesNotMatch(text, /HIDDENVALUE|PRINTONLY/, 'what the form did not show stays unseen');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
