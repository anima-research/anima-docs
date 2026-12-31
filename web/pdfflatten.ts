// Making a filled-in form part of the pages: its fields become plain drawings.

import { AnnotationFlags, PDFArray, PDFDict, PDFName, PDFNumber, PDFRef, PDFStream, PDFWidgetAnnotation, type PDFDocument } from '@cantoo/pdf-lib';

const SUBTYPE = PDFName.of('Subtype');

/**
 * Flatten the document's form. The library chooses each field's drawing and puts it on the page as it stands in the
 * file; drawn there, and not by a viewer in a field, it needs a few things put right first (see `drawable`). Which
 * drawing is chosen, and what it says, is left to the library.
 */
export function flattenForm(doc: PDFDocument): void {
  const form = doc.getForm();
  form.updateFieldAppearances();
  for (const page of doc.getPages()) {
    for (const ref of page.node.Annots()?.asArray() ?? []) {
      const dict = doc.context.lookup(ref);
      if (!(dict instanceof PDFDict) || dict.lookup(SUBTYPE) !== PDFName.of('Widget')) continue;
      const widget = PDFWidgetAnnotation.fromDict(dict);
      const N = widget.AP()?.get(PDFName.of('N')), normal = doc.context.lookup(N);
      // One drawing, or one for each state of a box.
      if (normal instanceof PDFDict) dict.set(PDFName.of('AP'), doc.context.obj({ N: Object.fromEntries(normal.entries().map(([state, r]) => [state.decodeText(), drawable(doc, widget, r)])) }));
      else if (N instanceof PDFRef) dict.set(PDFName.of('AP'), doc.context.obj({ N: drawable(doc, widget, N) }));
    }
  }
  form.flatten({ updateFieldAppearances: false });
}

/** A field's drawing as it can stand on the page, looking as it does in the field. */
function drawable<T>(doc: PDFDocument, widget: PDFWidgetAnnotation, ref: T): T | PDFRef {
  const { context } = doc, drawing = context.lookup(ref as PDFRef);
  if (!(drawing instanceof PDFStream)) return ref;
  const { width, height } = widget.getRectangle();
  // Hidden, for print only, or of no size: the signer did not see it, so it is not on what they signed.
  if (widget.hasFlag(AnnotationFlags.Hidden) || widget.hasFlag(AnnotationFlags.NoView) || !width || !height) return context.register(context.formXObject([]));
  // Some writers (Acrobat among them) leave this out. Viewers forgive that in a field, but skip a drawing on a page that does not say what it is.
  if (!drawing.dict.has(SUBTYPE)) drawing.dict.set(SUBTYPE, PDFName.of('Form'));
  const fit = fitting(drawing, width, height);
  if (!fit) return ref;
  return context.register(context.stream(`${fit.map((n) => n.toFixed(5)).join(' ')} cm /Drawing Do`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, width, height], Resources: { XObject: { Drawing: ref as PDFRef } } }));
}

/** What fits a drawing's box, turned by its matrix, into a field of this size, as viewers do; null when it fits as it is. */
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
