// Making a filled-in form part of the pages: its fields become plain drawings.

import { PDFDict, PDFName, PDFStream, type PDFDocument } from '@cantoo/pdf-lib';

/**
 * Flatten the document's form. The library puts each field's appearance on the page as it stands in the
 * file, and some writers (Acrobat among them) leave `/Subtype /Form` out of it: viewers forgive that in a
 * field, but skip a drawing on a page that does not say what it is, and the field's value is gone from
 * sight. So every appearance put on a page is given it.
 */
export function flattenForm(doc: PDFDocument): void {
  doc.getForm().flatten();
  for (const page of doc.getPages()) {
    const drawings = page.node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict);
    for (const [name, ref] of drawings?.entries() ?? []) {
      if (!name.decodeText().startsWith('FlatWidget')) continue;
      const drawing = doc.context.lookup(ref);
      if (drawing instanceof PDFStream) drawing.dict.set(PDFName.of('Subtype'), PDFName.of('Form'));
    }
  }
}
