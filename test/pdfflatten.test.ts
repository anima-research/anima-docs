// A signed form shows what the form showed: the values the signer did not touch, also when the program that
// filled them in left their appearances without a /Subtype (Acrobat does), and not the fields that were hidden.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AnnotationFlags, PDFBool, PDFDict, PDFDocument, PDFHexString, PDFName, PDFStream, PDFString, StandardFonts, type PDFPage } from '@cantoo/pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import { flattenForm, rewritten } from '../web/pdfflatten.js';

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

test('a field is flattened as a viewer shows it: a stale drawing, boxes whose value and state differ, a drawing of another size', { skip: !hasPdfText && 'pdftotext is not installed' }, async () => {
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
  // Radio buttons are the other way round: the group's value says which is chosen.
  field(page, { FT: 'Btn', Ff: 1 << 15, T: PDFString.of('plan'), V: 'A', AS: 'Off', Rect: [72, 470, 172, 490], AP: { N: { A: drawn('CHOSEN', [0, 0, 100, 20], 2, 5, 12), Off: drawn('UNCHOSEN', [0, 0, 100, 20], 2, 5, 12) } } });
  // Neither a state nor a value: an empty box, still drawn.
  field(page, { FT: 'Btn', T: PDFString.of('empty'), Rect: [72, 440, 172, 460], AP: { N: { Yes: drawn('FULL', [0, 0, 100, 20], 2, 5, 12), Off: drawn('EMPTY', [0, 0, 100, 20], 2, 5, 12) } } });
  // An invisible signature has no size at all.
  field(page, { FT: 'Sig', T: PDFString.of('invisible'), Rect: [0, 0, 0, 0], AP: { N: drawn('NOSIZE', [0, 0, 0, 0], 0, 0, 12) } });
  // Only a default value, which viewers show: its drawing stays.
  field(page, { FT: 'Tx', T: PDFString.of('country'), DV: PDFString.of('CANADA'), DA: PDFString.of('/Helv 12 Tf 0 g'), Rect: [72, 340, 272, 360], AP: { N: drawn('CANADA', [0, 0, 200, 20], 2, 5, 12) } });
  // Drawn at twice the size, in a box that starts elsewhere; and turned by its matrix.
  field(page, { FT: 'Sig', T: PDFString.of('stamp'), Rect: [100, 400, 300, 440], AP: { N: drawn('STAMP', [1000, 1000, 1400, 1080], 1100, 1020, 24) } });
  field(page, { FT: 'Sig', T: PDFString.of('turned'), Rect: [300, 200, 320, 300], AP: { N: drawn('TURNED', [0, 0, 100, 20], 10, 5, 12, { Matrix: [0, 1, -1, 0, 0, 0] }) } });

  const read = await PDFDocument.load(await doc.save({ updateFieldAppearances: false }));
  flattenForm(read, await read.embedFont(StandardFonts.Helvetica));
  const words = wordsOf(await read.save());
  assert.ok(words.has('USD200') && !words.has('USD100'), `the value, not its old drawing: ${[...words.keys()]}`);
  assert.ok(words.has('UNTICKED') && !words.has('TICKED'), `the box as it was shown: ${[...words.keys()]}`);
  assert.ok(words.has('CHOSEN') && !words.has('UNCHOSEN'), `the radio button of the group's value: ${[...words.keys()]}`);
  assert.ok(words.has('EMPTY') && !words.has('FULL') && !words.has('NOSIZE') && words.has('CANADA'), `${[...words.keys()]}`);
  const stamp = words.get('STAMP')!, turned = words.get('TURNED')!;
  assert.ok(Math.abs(stamp.x - 150) < 2 && Math.abs(stamp.y - 410) < 6, `fitted into its field: ${JSON.stringify(stamp)}`);
  assert.ok(turned.x >= 298 && turned.x < 320 && turned.y > 205 && turned.y < 215, `turned within its field: ${JSON.stringify(turned)}`);
});

test('a value the form was given without a drawing is written with a font that has it, or the form stays a form', { skip: !hasPdfText && 'pdftotext is not installed' }, async () => {
  const blank = await PDFDocument.create();
  const t = blank.getForm().createTextField('name');
  t.addToPage(blank.addPage([612, 792]), { x: 72, y: 600, width: 200, height: 20 });
  t.acroField.setValue(PDFHexString.fromText('Аліса'));
  blank.getForm().acroForm.dict.set(PDFName.of('NeedAppearances'), PDFBool.True);
  const bytes = await blank.save({ updateFieldAppearances: false });

  const doc = await PDFDocument.load(bytes);
  doc.registerFontkit(fontkit as never);
  assert.deepEqual(rewritten(doc).map((r) => r.text), ['Аліса']);
  flattenForm(doc, await doc.embedFont(readFileSync(new URL('../node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf', import.meta.url))));
  assert.deepEqual([...wordsOf(await doc.save()).keys()], ['Аліса']);

  const other = await PDFDocument.load(bytes), helvetica = await other.embedFont(StandardFonts.Helvetica);
  assert.throws(() => flattenForm(other, helvetica));
  assert.equal(other.getForm().getTextField('name').getText(), 'Аліса');
});

test('a drawing that shows its value is kept as it is, also when the file asks for new ones', async () => {
  const made = await PDFDocument.create();
  const page = made.addPage([612, 792]), font = await made.embedFont(StandardFonts.Helvetica);
  const N = made.context.register(made.context.stream('0 0 1 rg BT /F 7 Tf 2 5 Td (Suite \\(2\\)) Tj ET', { BBox: [0, 0, 200, 20], Resources: { Font: { F: font.ref } } }));
  const ref = made.context.register(made.context.obj({ Type: 'Annot', Subtype: 'Widget', FT: 'Tx', T: PDFString.of('unit'), V: PDFHexString.fromText('Suite (2)'), F: 4, P: page.ref, Rect: [72, 600, 272, 620], AP: { N } }));
  page.node.addAnnot(ref);
  made.getForm().acroForm.addField(ref);
  made.getForm().acroForm.dict.set(PDFName.of('NeedAppearances'), PDFBool.True);
  const doc = await PDFDocument.load(await made.save({ updateFieldAppearances: false }));
  assert.deepEqual(rewritten(doc), []);
  doc.getForm().getTextField('unit').acroField.setValue(PDFString.of('Suite 3'));
  assert.deepEqual(rewritten(doc).map((r) => r.text), ['Suite 3']);
});

test('what a stale form is taken to show: hex, dropdown labels, drawings that cannot be read, fields nobody sees', { skip: !hasPdfText && 'pdftotext is not installed' }, async () => {
  const made = await PDFDocument.create();
  const page = made.addPage([612, 792]), font = await made.embedFont(StandardFonts.Helvetica);
  const drawn = (content: string, more = {}) => made.context.register(made.context.stream(content, { BBox: [0, 0, 200, 20], Resources: { Font: { F: font.ref } }, ...more }));
  const field = (name: string, y: number, entries: Record<string, any>) => {
    const ref = made.context.register(made.context.obj({ Type: 'Annot', Subtype: 'Widget', T: PDFString.of(name), F: 4, P: page.ref, DA: PDFString.of('/Helv 12 Tf 0 g'), Rect: [72, y, 272, y + 20], ...entries }));
    page.node.addAnnot(ref);
    made.getForm().acroForm.addField(ref);
  };
  made.getForm().acroForm.dict.set(PDFName.of('NeedAppearances'), PDFBool.True);
  field('hex', 600, { FT: 'Tx', V: PDFString.of('USD200'), AP: { N: drawn('BT /F 12 Tf 2 5 Td <555344313030> Tj ET') } });
  field('state', 560, { FT: 'Ch', Ff: 1 << 17, V: PDFString.of('02'), Opt: [[PDFString.of('01'), PDFString.of('UTAH')], [PDFString.of('02'), PDFString.of('NEVADA')]], AP: { N: drawn('BT /F 12 Tf 2 5 Td (UTAH) Tj ET') } });
  field('unreadable', 520, { FT: 'Tx', V: PDFString.of('LEFT'), AP: { N: drawn('x', { Filter: 'Nonesuch' }) } });
  field('hidden', 480, { FT: 'Tx', F: 2, V: PDFHexString.fromText('東京') });

  const doc = await PDFDocument.load(await made.save({ updateFieldAppearances: false }));
  assert.deepEqual(rewritten(doc).map((r) => r.text), ['USD200', 'NEVADA']);
  flattenForm(doc, await doc.embedFont(StandardFonts.Helvetica));
  const words = [...wordsOf(await doc.save()).keys()];
  assert.ok(words.includes('USD200') && words.includes('NEVADA') && !words.includes('USD100') && !words.includes('UTAH') && !words.includes('02'), `${words}`);
});
