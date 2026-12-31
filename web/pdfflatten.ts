// Making a filled-in form part of the pages: its fields become plain drawings.

import { AnnotationFlags, PDFDict, PDFName, PDFStream, PDFWidgetAnnotation, type PDFDocument } from '@cantoo/pdf-lib';

const SUBTYPE = PDFName.of('Subtype');

/**
 * Flatten the document's form, so that the pages show what the form showed. The library puts each field's
 * appearance on the page as it stands in the file, and two things are lost on the way:
 *  - Some writers (Acrobat among them) leave `/Subtype /Form` out of an appearance. Viewers forgive that in a
 *    field, but skip a drawing on a page that does not say what it is: the value would be gone from sight.
 *  - A field that is not shown (hidden, or for print only) would be drawn like any other: it is drawn empty.
 */
export function flattenForm(doc: PDFDocument): void {
  const form = doc.getForm();
  form.updateFieldAppearances();
  for (const page of doc.getPages()) {
    for (const ref of page.node.Annots()?.asArray() ?? []) {
      const dict = doc.context.lookup(ref);
      if (!(dict instanceof PDFDict) || dict.lookup(SUBTYPE) !== PDFName.of('Widget')) continue;
      const widget = PDFWidgetAnnotation.fromDict(dict);
      const normal = widget.AP()?.lookup(PDFName.of('N'));
      // One drawing, or one for each state of a box.
      const states = normal instanceof PDFDict ? normal.entries() : [];
      if (widget.hasFlag(AnnotationFlags.Hidden) || widget.hasFlag(AnnotationFlags.NoView)) {
        const blank = doc.context.register(doc.context.formXObject([]));
        const N = normal instanceof PDFDict ? doc.context.obj(Object.fromEntries([['Off', blank], ...states.map(([name]) => [name.decodeText(), blank])])) : blank;
        dict.set(PDFName.of('AP'), doc.context.obj({ N }));
        continue;
      }
      for (const drawing of normal instanceof PDFDict ? states.map(([, r]) => doc.context.lookup(r)) : [normal]) {
        if (drawing instanceof PDFStream && !drawing.dict.has(SUBTYPE)) drawing.dict.set(SUBTYPE, PDFName.of('Form'));
      }
    }
  }
  form.flatten({ updateFieldAppearances: false });
}
