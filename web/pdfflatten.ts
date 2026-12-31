// Making a filled-in form part of the pages: its fields become plain drawings.

import { AnnotationFlags, PDFArray, PDFBool, PDFDict, PDFDropdown, PDFName, PDFNumber, PDFOptionList, PDFRef, PDFStream, PDFTextField, PDFWidgetAnnotation, type PDFDocument, type PDFFont } from '@cantoo/pdf-lib';

const N = PDFName.of('N'), V = PDFName.of('V'), SUBTYPE = PDFName.of('Subtype');

/**
 * Flatten the document's form, so that the pages show what the form showed. The library puts a field's
 * appearance on the page as it stands in the file, which is not always what a viewer makes of it. So each
 * field is first given the one drawing a viewer shows for it. `font` writes the values that need writing anew.
 */
export function flattenForm(doc: PDFDocument, font: PDFFont): void {
  const form = doc.getForm();
  form.updateFieldAppearances(font);
  // The file says its appearances may be older than its values: viewers write them anew, and so do we.
  if (form.acroForm.dict.lookup(PDFName.of('NeedAppearances')) === PDFBool.True) {
    for (const f of form.getFields()) if (f instanceof PDFTextField || f instanceof PDFDropdown || f instanceof PDFOptionList) f.updateAppearances(font);
  }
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
  const { context } = doc;
  let ref = widget.AP()?.get(N);
  const normal = context.lookup(ref);
  if (!normal) return;
  // A box has a drawing for each state; its own state says which is shown, whatever the form's value is.
  if (normal instanceof PDFDict) {
    const state = widget.getAppearanceState() ?? widget.dict.lookup(V) ?? widget.dict.lookupMaybe(PDFName.of('Parent'), PDFDict)?.lookup(V);
    ref = state instanceof PDFName ? normal.get(state) : undefined;
  }
  // Hidden, or for print only: the signer did not see it, so it is not on what they signed.
  if (widget.hasFlag(AnnotationFlags.Hidden) || widget.hasFlag(AnnotationFlags.NoView)) ref = undefined;

  const { width, height } = widget.getRectangle();
  const drawing = context.lookup(ref);
  let content = '';
  if (drawing instanceof PDFStream) {
    // Some writers (Acrobat among them) leave this out. Viewers forgive that in a field, but skip a drawing on a page that does not say what it is.
    if (!drawing.dict.has(SUBTYPE)) drawing.dict.set(SUBTYPE, PDFName.of('Form'));
    // The drawing's box, turned by its matrix, is fitted into the field.
    const b = drawing.dict.lookupMaybe(PDFName.of('BBox'), PDFArray)?.asRectangle() ?? { x: 0, y: 0, width, height };
const M = drawing.dict.lookupMaybe(PDFName.of('Matrix'), PDFArray);
    const [ma, mb, mc, md, me, mf] = M ? M.asArray().map((_, i) => M.lookup(i, PDFNumber).asNumber()) : [1, 0, 0, 1, 0, 0];
    const corners = [[b.x, b.y], [b.x + b.width, b.y], [b.x, b.y + b.height], [b.x + b.width, b.y + b.height]];
    const xs = corners.map(([x, y]) => ma * x + mc * y + me), ys = corners.map(([x, y]) => mb * x + md * y + mf);
    const x0 = Math.min(...xs), y0 = Math.min(...ys), sx = width / (Math.max(...xs) - x0 || width), sy = height / (Math.max(...ys) - y0 || height);
    content = `${[sx, 0, 0, sy, -x0 * sx, -y0 * sy].map((n) => n.toFixed(5)).join(' ')} cm /Drawing Do`;
  }
  const shown = context.register(context.stream(content, {
    Type: 'XObject', Subtype: 'Form', BBox: [0, 0, width, height],
    Resources: content && ref instanceof PDFRef ? { XObject: { Drawing: ref } } : {},
  }));
  widget.dict.set(PDFName.of('AP'), context.obj({ N: normal instanceof PDFDict ? { Off: shown } : shown }));
}
