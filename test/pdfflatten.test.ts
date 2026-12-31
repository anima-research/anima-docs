// A signed form shows what the form showed: the values the signer did not touch, also when the program that
// filled them in left their appearances without a /Subtype (Acrobat does), and not the fields that were hidden.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnnotationFlags, PDFBool, PDFDict, PDFDocument, PDFName, PDFStream, PDFString, StandardFonts, type PDFPage } from '@cantoo/pdf-lib';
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

/** The words of a PDF with where they start, in points from the bottom left. */
function wordsOf(bytes: Uint8Array): Map<string, { x: number; y: number }> {
  const dir = mkdtempSync(join(tmpdir(), 'adocs-flat-'));
  try {
    writeFileSync(join(dir, 'signed.pdf'), bytes);
    const boxes = execFileSync('pdftotext', ['-bbox', join(dir, 'signed.pdf'), '-'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return new Map([...boxes.matchAll(/xMin="([\d.-]+)" yMin="[\d.-]+" xMax="[\d.-]+" yMax="([\d.-]+)">([^<]+)</g)].map((m) => [m[3], { x: Number(m[1]), y: 792 - Number(m[2]) }]));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('flattening keeps the fields the signer did not touch, whoever filled them in', async () => {
  const doc = await PDFDocument.load(await filledElsewhere());
  doc.getForm().getTextField('name').setText('NEWNAME');
  flattenForm(doc, await doc.embedFont(StandardFonts.Helvetica));
  const bytes = await doc.save();

  const out = await PDFDocument.load(bytes);
  assert.equal(out.getForm().getFields().length, 0, 'the form is flat');
  const drawings = out.getPage(0).node.Resources()!.lookup(PDFName.of('XObject'), PDFDict).entries().map(([name, r]) => [name.decodeText(), (out.context.lookup(r) as PDFStream).dict.get(PDFName.of('Subtype'))] as const);
  assert.equal(drawings.length, 6);
  for (const [name, subtype] of drawings) assert.equal(subtype, PDFName.of(name === 'FlatWidgetLogo' ? 'Image' : 'Form'), `${name} says what it is`);

  if (!hasPdfText) return;
  const words = [...wordsOf(bytes).keys()];
  assert.ok(words.includes('RATE200'), 'the untouched value is still read');
  assert.ok(words.includes('NEWNAME') && !words.includes('OLDNAME'), 'the changed one is the new one');
  assert.ok(!words.includes('HIDDENVALUE') && !words.includes('PRINTONLY'), 'what the form did not show stays unseen');
});

test('a field is flattened as a viewer shows it: a stale drawing, a box whose value says otherwise, a drawing of another size', { skip: !hasPdfText && 'pdftotext is not installed' }, async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const form = doc.getForm();
  const drawn = (word: string, box: number[], x: number, y: number, size: number, more = {}) => doc.context.register(doc.context.stream(`BT /F ${size} Tf ${x} ${y} Td (${word}) Tj ET`, { BBox: box, Resources: { Font: { F: font.ref } }, ...more }));
  const field = (at: PDFPage, entries: Record<string, any>) => {
    const ref = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Widget', F: 4, P: at.ref, ...entries }));
    at.node.addAnnot(ref);
    form.acroForm.addField(ref);
  };
  // The value was changed without its drawing, and the file says so.
  form.acroForm.dict.set(PDFName.of('NeedAppearances'), PDFBool.True);
  field(page, { FT: 'Tx', T: PDFString.of('rate'), V: PDFString.of('USD200'), DA: PDFString.of('/Helv 12 Tf 0 g'), Rect: [72, 600, 272, 620], AP: { N: drawn('USD100', [0, 0, 200, 20], 2, 5, 12) } });
  // Shown unticked, though the form's value is Yes.
  field(page, { FT: 'Btn', T: PDFString.of('agree'), V: 'Yes', AS: 'Off', Rect: [72, 500, 172, 520], AP: { N: { Yes: drawn('TICKED', [0, 0, 100, 20], 2, 5, 12), Off: drawn('UNTICKED', [0, 0, 100, 20], 2, 5, 12) } } });
  // Drawn at twice the size, in a box that starts elsewhere; and turned by its matrix.
  field(page, { FT: 'Sig', T: PDFString.of('stamp'), Rect: [100, 400, 300, 440], AP: { N: drawn('STAMP', [1000, 1000, 1400, 1080], 1100, 1020, 24) } });
  field(page, { FT: 'Sig', T: PDFString.of('turned'), Rect: [300, 200, 320, 300], AP: { N: drawn('TURNED', [0, 0, 100, 20], 10, 5, 12, { Matrix: [0, 1, -1, 0, 0, 0] }) } });

  flattenForm(doc, font);
  const words = wordsOf(await doc.save());
  assert.ok(words.has('USD200') && !words.has('USD100'), `the value, not its old drawing: ${[...words.keys()]}`);
  assert.ok(words.has('UNTICKED') && !words.has('TICKED'), `the box as it was shown: ${[...words.keys()]}`);
  const stamp = words.get('STAMP')!, turned = words.get('TURNED')!;
  assert.ok(Math.abs(stamp.x - 150) < 2 && Math.abs(stamp.y - 410) < 6, `fitted into its field: ${JSON.stringify(stamp)}`);
  assert.ok(turned.x >= 298 && turned.x < 320 && turned.y > 205 && turned.y < 215, `turned within its field: ${JSON.stringify(turned)}`);
});
