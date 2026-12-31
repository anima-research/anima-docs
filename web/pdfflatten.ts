// Making a filled-in form part of the pages: its fields become plain drawings.

import { AnnotationFlags, PDFArray, PDFBool, PDFDict, PDFDropdown, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFStream, PDFString, PDFTextField, PDFWidgetAnnotation, decodePDFRawStream, type PDFDocument, type PDFFont, type PDFRef } from '@cantoo/pdf-lib';

const N = PDFName.of('N'), V = PDFName.of('V'), OFF = PDFName.of('Off'), SUBTYPE = PDFName.of('Subtype');
const RADIO = 1 << 15;

/** Whether the font has every character of a text. */
export function holds(font: PDFFont, text: string): boolean {
  const set = new Set(font.getCharacterSet());
  return [...text].every((ch) => ch === '\n' || ch === '\r' || set.has(ch.codePointAt(0)!));
}

/** Hidden, for print only, or of no size: not seen by who fills in the form. */
function unseen(widget: PDFWidgetAnnotation): boolean {
  const { width, height } = widget.getRectangle();
  return widget.hasFlag(AnnotationFlags.Hidden) || widget.hasFlag(AnnotationFlags.NoView) || !width || !height;
}

/** Whether a field's drawing shows something else than its value, as far as the drawing can be read. */
function outdated(doc: PDFDocument, widget: PDFWidgetAnnotation, value: string): boolean {
  const drawing = doc.context.lookup(widget.AP()?.get(N));
  if (!(drawing instanceof PDFRawStream)) return false;
  let content: string;
  try { content = new TextDecoder('latin1').decode(decodePDFRawStream(drawing).decode()); } catch { return false; }
  const bare = (t: string) => t.replace(/\s+/g, '');
  const text = bare([...content.matchAll(/\(((?:\\[^]|[^\\()])*)\)|<([\da-f\s]*)>(?!>)/gi)].map((m) => (m[1] !== undefined ? PDFString.of(m[1]) : PDFHexString.of(bare(m[2]))).decodeText()).join(''));
  // Codes that are not letters are the font's own, and say nothing here: such a drawing is taken to be right.
  return text !== bare(value) && !/[\x00-\x1f\ufffd]/.test(text);
}

/**
 * The text fields and dropdowns whose values are written anew when the form is flattened, with what they show: they have
 * no drawing, or the file says its drawings may be older than its values (viewers write them anew, too) and this one is.
 */
export function rewritten(doc: PDFDocument): { field: PDFTextField | PDFDropdown; text: string }[] {
  const form = doc.getForm(), stale = form.acroForm.dict.lookup(PDFName.of('NeedAppearances')) === PDFBool.True;
  return form.getFields().flatMap((field) => {
    if (!(field instanceof PDFTextField || field instanceof PDFDropdown)) return [];
    const value = field.acroField.V(), seen = field.acroField.getWidgets().filter((w) => !unseen(w));
    if (!seen.length || !(value instanceof PDFString || value instanceof PDFHexString)) return [];
    let text = value.decodeText();
    // A dropdown's value may stand for a label, which is what it shows.
    if (field instanceof PDFDropdown) text = field.acroField.getOptions().find((o) => o.value.decodeText() === text)?.display?.decodeText() ?? text;
    return field.needsAppearancesUpdate() || (stale && seen.some((w) => outdated(doc, w, text))) ? [{ field, text }] : [];
  });
}

/**
 * Flatten the document's form, so that the pages show what the form showed. The library puts a field's
 * appearance on the page as it stands in the file, which is not always what a viewer makes of it. So each
 * field is first given the one drawing a viewer shows for it. `font` writes the values that are written anew;
 * when it cannot write one, this throws and the form stays a form: the value is still in it.
 */
export function flattenForm(doc: PDFDocument, font: PDFFont): void {
  const form = doc.getForm(), anew = rewritten(doc);
  if (!anew.every((r) => holds(font, r.text))) throw new Error('A value in this form is in a script no font here holds.');
  for (const { field, text } of anew) {
    field.acroField.dict.set(V, PDFHexString.fromText(text));
    field.updateAppearances(font);
  }
  form.updateFieldAppearances(font);
  for (const page of doc.getPages()) {
    for (const ref of page.node.Annots()?.asArray() ?? []) {
      const dict = doc.context.lookup(ref);
      if (dict instanceof PDFDict && dict.lookup(SUBTYPE) === PDFName.of('Widget')) showAsViewed(doc, PDFWidgetAnnotation.fromDict(dict));
    }
  }
  form.flatten({ updateFieldAppearances: false });
}

/** Give a field the one drawing a viewer shows for it, in the field's own size. */
function showAsViewed(doc: PDFDocument, widget: PDFWidgetAnnotation): void {
  const { context } = doc, { dict } = widget;
  let ref = widget.AP()?.get(N) as PDFRef | undefined;
  const normal = context.lookup(ref);
  if (!normal) return;
  // A box has a drawing for each state. A checkbox's own state says which is shown; of radio buttons, the one the group's value names.
  if (normal instanceof PDFDict) {
    const inherited = (key: PDFName, d: PDFDict | undefined): unknown => d && (d.lookup(key) ?? inherited(key, d.lookupMaybe(PDFName.of('Parent'), PDFDict)));
    const flags = inherited(PDFName.of('Ff'), dict), value = inherited(V, dict);
    const radio = flags instanceof PDFNumber && (flags.asNumber() & RADIO) !== 0;
    const state = radio ? value : widget.getAppearanceState() ?? value;
    ref = ((state instanceof PDFName ? normal.get(state) : undefined) ?? normal.get(OFF)) as PDFRef | undefined;
  }
  // The signer did not see it, so it is not on what they signed.
  if (unseen(widget)) ref = undefined;

  const drawing = context.lookup(ref);
  let shown = ref;
  if (!(drawing instanceof PDFStream)) shown = context.register(context.formXObject([]));
  else {
    // Some writers (Acrobat among them) leave this out. Viewers forgive that in a field, but skip a drawing on a page that does not say what it is.
    if (!drawing.dict.has(SUBTYPE)) drawing.dict.set(SUBTYPE, PDFName.of('Form'));
    const { width, height } = widget.getRectangle();
    const fit = fitting(drawing, width, height);
    if (fit) shown = context.register(context.stream(`${fit.map((n) => n.toFixed(5)).join(' ')} cm /Drawing Do`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, width, height], Resources: { XObject: { Drawing: ref! } } }));
  }
  dict.set(PDFName.of('AP'), context.obj({ N: normal instanceof PDFDict ? { Off: shown! } : shown! }));
}

/** What fits a drawing's box, turned by its matrix, into a field of this size; null when it fits as it is. */
function fitting(drawing: PDFStream, width: number, height: number): number[] | null {
  const box = drawing.dict.lookupMaybe(PDFName.of('BBox'), PDFArray)?.asRectangle();
  if (!box) return null;
  const M = drawing.dict.lookupMaybe(PDFName.of('Matrix'), PDFArray);
  const [a, b, c, d, e, f] = M ? M.asArray().map((_, i) => M.lookup(i, PDFNumber).asNumber()) : [1, 0, 0, 1, 0, 0];
  const corners = [[box.x, box.y], [box.x + box.width, box.y], [box.x, box.y + box.height], [box.x + box.width, box.y + box.height]];
  const xs = corners.map(([x, y]) => a * x + c * y + e), ys = corners.map(([x, y]) => b * x + d * y + f);
  const x0 = Math.min(...xs), y0 = Math.min(...ys), w = Math.max(...xs) - x0, h = Math.max(...ys) - y0;
  if (!w || !h || [x0, y0, w - width, h - height].every((n) => Math.abs(n) < 0.01)) return null;
  return [width / w, 0, 0, height / h, (-x0 * width) / w, (-y0 * height) / h];
}
