import { invoicePdf } from './invoice-pdf';

describe('invoicePdf', () => {
  const pdf = invoicePdf(['Invoice for order 42', 'Total: 25.00 (paid)', 'café']).toString('ascii');

  it('is framed as a PDF', () => {
    expect(pdf.startsWith('%PDF-1.4\n')).toBe(true);
    expect(pdf.endsWith('%%EOF\n')).toBe(true);
  });

  it('has a cross-reference table whose offsets point at the objects', () => {
    const xrefOffset = Number(/startxref\n(\d+)\n/.exec(pdf)![1]);
    expect(pdf.slice(xrefOffset, xrefOffset + 4)).toBe('xref');
    const offsets = [...pdf.matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
    expect(offsets).toHaveLength(5);
    offsets.forEach((offset, i) => expect(pdf.slice(offset).startsWith(`${i + 1} 0 obj\n`)).toBe(true));
  });

  it('declares the real stream length', () => {
    const [, length, stream] = /\/Length (\d+) >>\nstream\n([\s\S]*)\nendstream/.exec(pdf)!;
    expect(stream).toHaveLength(Number(length));
  });

  it('escapes parentheses and replaces characters the font cannot show', () => {
    expect(pdf).toContain('(Total: 25.00 \\(paid\\)) Tj');
    expect(pdf).toContain('(caf?) Tj');
  });
});
