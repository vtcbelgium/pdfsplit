import { describe, it, expect, beforeAll } from 'vitest';
import { PDFDocument, degrees } from 'pdf-lib';
import {
  parsePageRange,
  resolveEffectivePages,
  splitPdf,
  splitIntoIndividualPdfs,
  mergePdfs,
  reorderAndRotatePdf,
  generateSamplePdf,
} from '../src/pdf-engine.ts';

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function pdfHeader(bytes: Uint8Array): string {
  return String.fromCharCode(...bytes.subarray(0, 5));
}

async function anglesOf(bytes: Uint8Array): Promise<number[]> {
  const doc = await PDFDocument.load(bytes);
  return doc.getPages().map((page) => page.getRotation().angle);
}

async function pdfWithRotations(angles: number[]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (const angle of angles) {
    const page = doc.addPage([200, 400]);
    page.setRotation(degrees(angle));
  }
  return doc.save();
}

describe('page-range parser boundaries', () => {
  it('drops negative page tokens and keeps later valid pages', () => {
    expect(parsePageRange('-1, -5, 3, -2')).toEqual([3]);
    expect(parsePageRange('-4')).toEqual([]);
  });

  it('ignores reversed ranges, including ranges with spaces around the hyphen', () => {
    expect(parsePageRange('5-1, 8-2')).toEqual([]);
    expect(parsePageRange('5 - 1')).toEqual([]);
    expect(parsePageRange('10-10')).toEqual([10]);
  });

  it('ignores zero, ranges that start at zero, and open-ended hyphens', () => {
    expect(parsePageRange('0')).toEqual([]);
    expect(parsePageRange('00')).toEqual([]);
    expect(parsePageRange('0-5')).toEqual([]);
    expect(parsePageRange('5-')).toEqual([]);
    expect(parsePageRange('-5')).toEqual([]);
    expect(parsePageRange('1--5')).toEqual([]);
    expect(parsePageRange('1 - - 5')).toEqual([]);
    expect(parsePageRange('1-2-3')).toEqual([]);
  });

  it('includes the page equal to maxPages and drops anything above it', () => {
    expect(parsePageRange('5-10', 5)).toEqual([5]);
    expect(parsePageRange('5', 5)).toEqual([5]);
    expect(parsePageRange('6', 5)).toEqual([]);
    expect(parsePageRange('8-10', 5)).toEqual([]);
    expect(parsePageRange('2, 6, 8', 6)).toEqual([2, 6]);
  });

  it('treats a non-positive or non-finite maxPages as no selectable pages', () => {
    expect(parsePageRange('1-5, 2', 0)).toEqual([]);
    expect(parsePageRange('1-5', -3)).toEqual([]);
    expect(parsePageRange('1-3', Number.NaN)).toEqual([]);
    expect(parsePageRange('1-3', Number.POSITIVE_INFINITY)).toEqual([]);
    expect(parsePageRange('1-10', 0.5)).toEqual([]);
    expect(parsePageRange('', 0)).toEqual([]);
  });

  it('clamps a fractional maxPages to the integers that fall inside it', () => {
    expect(parsePageRange('1-10', 1.9)).toEqual([1]);
    expect(parsePageRange('1, 2', 1.9)).toEqual([1]);
  });

  it('accepts leading zeros and collapses duplicate overlapping tokens into a sorted set', () => {
    expect(parsePageRange('01-03, 03, 2')).toEqual([1, 2, 3]);
    expect(parsePageRange('5, 1-3, 2, 4, 5')).toEqual([1, 2, 3, 4, 5]);
    expect(parsePageRange('1-5, 3-7')).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(parsePageRange('4-4')).toEqual([4]);
  });

  it('reparses its own output without changing the page list', () => {
    const pages = parsePageRange('8, 1-3, 2, 10-12');
    expect(pages).toEqual([1, 2, 3, 8, 10, 11, 12]);
    expect(parsePageRange(pages.join(','))).toEqual(pages);
    expect(parsePageRange(pages.join(', '))).toEqual(pages);
  });
});

describe('page-range parser malformed tokens and unicode', () => {
  it('ignores tokens with trailing junk instead of keeping a numeric prefix', () => {
    expect(parsePageRange('12abc')).toEqual([]);
    expect(parsePageRange('1e2')).toEqual([]);
    expect(parsePageRange('1.5')).toEqual([]);
    expect(parsePageRange('+3')).toEqual([]);
    expect(parsePageRange('8)')).toEqual([]);
    expect(parsePageRange('1_000')).toEqual([]);
    expect(parsePageRange('1-3xyz')).toEqual([]);
    expect(parsePageRange('2foo-4')).toEqual([]);
    expect(parsePageRange('(1-3)')).toEqual([]);
    expect(parsePageRange('1, foo, 4bar, 2')).toEqual([1, 2]);
  });

  it('does not treat unicode dashes as an ASCII range or as page 1', () => {
    expect(parsePageRange('1\u20133')).toEqual([]);
    expect(parsePageRange('1\u20143')).toEqual([]);
    expect(parsePageRange('1\u22123')).toEqual([]);
  });

  it('ignores fullwidth and Arabic-Indic digits', () => {
    expect(parsePageRange('\uFF11-\uFF13')).toEqual([]);
    expect(parsePageRange('\uFF11, \uFF12')).toEqual([]);
    expect(parsePageRange('\u0661\u060C\u0662')).toEqual([]);
  });

  it('ignores embedded nulls, zero-width spaces, and ideographic commas', () => {
    expect(parsePageRange('1\u00002')).toEqual([]);
    expect(parsePageRange('1\u200B2')).toEqual([]);
    expect(parsePageRange('1\u30012')).toEqual([]);
  });

  it('splits on NBSP and ASCII vertical and line whitespace', () => {
    expect(parsePageRange('1\u00A02\u00A03')).toEqual([1, 2, 3]);
    expect(parsePageRange('1\f2\v3\r\n4')).toEqual([1, 2, 3, 4]);
    expect(parsePageRange('1;2;3-4,')).toEqual([1, 2, 3, 4]);
    expect(parsePageRange(',,1,,')).toEqual([1]);
  });

  it('rejects a 15-digit page as a single safe integer and rejects longer digit strings', () => {
    const fifteen = '9'.repeat(15);
    expect(parsePageRange(fifteen)).toEqual([Number(fifteen)]);
    expect(Number.isSafeInteger(Number(fifteen))).toBe(true);
    expect(parsePageRange('9'.repeat(16))).toEqual([]);
    expect(parsePageRange('9'.repeat(400))).toEqual([]);
    expect(parsePageRange('9'.repeat(400))).not.toContain(Number.POSITIVE_INFINITY);
  });
});

describe('page-range parser huge ranges and ReDoS guards', () => {
  it('expands a multi-thousand-page range exactly', () => {
    const pages = parsePageRange('1-5000');
    expect(pages).toHaveLength(5000);
    expect(pages[0]).toBe(1);
    expect(pages[4999]).toBe(5000);
  });

  it('ignores a range that would expand past one million pages', () => {
    expect(parsePageRange('1-1000001')).toEqual([]);
    expect(parsePageRange(`4, 1-${'9'.repeat(12)}`)).toEqual([4]);
  });

  it('clamps a gigantic written end when maxPages is small', () => {
    expect(parsePageRange(`1-${'9'.repeat(12)}`, 4)).toEqual([1, 2, 3, 4]);
    expect(parsePageRange('1-1000001', 3)).toEqual([1, 2, 3]);
    expect(parsePageRange('1-1000001', 1_000_001)).toEqual([]);
  }, 2000);

  it('finishes pathological hyphen and repeated-token strings without hanging', () => {
    expect(parsePageRange(`${'-'.repeat(20_000)} ${' -'.repeat(5_000)}`)).toEqual([]);
    expect(parsePageRange('1-'.repeat(5_000))).toEqual([]);
    expect(parsePageRange('1-2,'.repeat(5_000))).toEqual([1, 2]);
  }, 2000);
});

describe('resolveEffectivePages blank versus invalid', () => {
  it('maps a blank range to every page and an invalid range to none', () => {
    expect(resolveEffectivePages('', 4)).toEqual([1, 2, 3, 4]);
    expect(resolveEffectivePages('   \t\n', 3)).toEqual([1, 2, 3]);
    expect(resolveEffectivePages('\u00A0', 2)).toEqual([1, 2]);
    expect(resolveEffectivePages('foo', 5)).toEqual([]);
    expect(resolveEffectivePages('0', 5)).toEqual([]);
    expect(resolveEffectivePages('2-1', 5)).toEqual([]);
    expect(resolveEffectivePages('---', 5)).toEqual([]);
  });

  it('does not treat a zero-width space as a blank all-pages request', () => {
    expect(parsePageRange('   ')).toEqual([]);
    expect(resolveEffectivePages('\u200B', 4)).toEqual([]);
  });

  it('returns no pages when pageCount is not a positive integer count', () => {
    expect(resolveEffectivePages('1-3', 0)).toEqual([]);
    expect(resolveEffectivePages('', 0)).toEqual([]);
    expect(resolveEffectivePages('1', -4)).toEqual([]);
    expect(resolveEffectivePages('', Number.NaN)).toEqual([]);
    expect(resolveEffectivePages('1-9', Number.NaN)).toEqual([]);
  });

  it('clamps requested pages to pageCount and sorts them', () => {
    expect(resolveEffectivePages('3,1,2', 12)).toEqual([1, 2, 3]);
    expect(resolveEffectivePages('1-100', 2)).toEqual([1, 2]);
    expect(resolveEffectivePages(`1-${'9'.repeat(8)}`, 3)).toEqual([1, 2, 3]);
    expect(resolveEffectivePages('2', 1)).toEqual([]);
    expect(resolveEffectivePages('', 1)).toEqual([1]);
  });
});

describe('malformed PDF bytes are rejected', () => {
  const samples: { name: string; bytes: Uint8Array }[] = [
    { name: 'empty buffer', bytes: new Uint8Array() },
    { name: 'plain text', bytes: new TextEncoder().encode('not a pdf') },
    { name: 'html document', bytes: new TextEncoder().encode('<html></html>') },
    { name: 'png signature', bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
    { name: 'header only', bytes: new TextEncoder().encode('%PDF-1.7') },
    { name: 'bom before header', bytes: new TextEncoder().encode('\uFEFF%PDF-1.7\n') },
    { name: 'zero-filled buffer', bytes: new Uint8Array(64) },
  ];

  for (const sample of samples) {
    it(`rejects a ${sample.name} in split, merge, individual split, and reorder`, async () => {
      const buf = toArrayBuffer(sample.bytes);
      await expect(splitPdf(buf, [1])).rejects.toThrow();
      await expect(splitIntoIndividualPdfs(buf, [1])).rejects.toThrow();
      await expect(mergePdfs([buf])).rejects.toThrow();
      await expect(reorderAndRotatePdf(buf, [{ pageIndex: 0 }])).rejects.toThrow();
    });
  }

  it('rejects a valid PDF whose header has been smashed and a file cut in half', async () => {
    const sample = await generateSamplePdf();
    const smashed = new Uint8Array(sample);
    smashed.set(new TextEncoder().encode('XXXX'), 0);
    await expect(splitPdf(toArrayBuffer(smashed), [1])).rejects.toThrow();

    const half = sample.subarray(0, Math.floor(sample.length / 2));
    await expect(splitPdf(toArrayBuffer(half), [1])).rejects.toThrow();
  });
});

describe('PDF metadata boundaries', () => {
  it('loads unicode, bidi, null, and delimiter metadata and still splits one page', async () => {
    const doc = await PDFDocument.create();
    doc.addPage([200, 200]);
    const title = 'héllo \u202Eoverride\u202C \u0000 <<%PDF>>';
    const author = `العربية עברית ${'A'.repeat(20_000)}`;
    doc.setTitle(title);
    doc.setAuthor(author);
    doc.setSubject('line1\nline2');
    doc.setKeywords(['<script>', 'a&b', 'ok']);

    const bytes = await doc.save();
    const reloaded = await PDFDocument.load(bytes);
    expect(reloaded.getTitle()).toBe(title);
    expect(reloaded.getAuthor()).toBe(author);
    expect(reloaded.getSubject()).toBe('line1\nline2');
    expect(reloaded.getKeywords()).toBe('<script> a&b ok');

    const extracted = await splitPdf(toArrayBuffer(bytes), [1]);
    expect(pdfHeader(extracted)).toBe('%PDF-');
    const extractedDoc = await PDFDocument.load(extracted);
    expect(extractedDoc.getPageCount()).toBe(1);
    expect(extractedDoc.getTitle()).toBeUndefined();
  });
});

describe('split, merge, and reorder boundaries', () => {
  let sample: Uint8Array;

  beforeAll(async () => {
    sample = await generateSamplePdf();
  });

  it('throws the extraction error when every requested page is missing or not an integer', async () => {
    const buf = toArrayBuffer(sample);
    await expect(splitPdf(buf, [])).rejects.toThrow('No valid pages selected for extraction.');
    await expect(splitPdf(buf, [0, -1, 99])).rejects.toThrow('No valid pages selected for extraction.');
    await expect(splitPdf(buf, [1.5, Number.NaN, Number.POSITIVE_INFINITY])).rejects.toThrow(
      'No valid pages selected for extraction.',
    );
  });

  it('keeps duplicate pages and caller order while dropping out-of-range numbers', async () => {
    const stamped = await pdfWithRotations([90, 180, 270]);
    const extracted = await splitPdf(toArrayBuffer(stamped), [3, 0, 1, 3, 99, -2]);
    expect(await anglesOf(extracted)).toEqual([270, 90, 270]);
  });

  it('splits every page when the page list is omitted and rejects an explicit empty list', async () => {
    const all = await splitIntoIndividualPdfs(toArrayBuffer(sample));
    expect(all.map((entry) => entry.pageNumber)).toEqual([1, 2, 3, 4]);
    for (const entry of all) {
      expect(pdfHeader(entry.bytes)).toBe('%PDF-');
      expect((await PDFDocument.load(entry.bytes)).getPageCount()).toBe(1);
    }

    await expect(splitIntoIndividualPdfs(toArrayBuffer(sample), [])).rejects.toThrow(
      'No valid pages selected to split into individual PDFs.',
    );
    await expect(splitIntoIndividualPdfs(toArrayBuffer(sample), [0, 1.2, 9])).rejects.toThrow(
      'No valid pages selected to split into individual PDFs.',
    );
  });

  it('preserves requested order for individual pages', async () => {
    const stamped = await pdfWithRotations([0, 90, 180]);
    const parts = await splitIntoIndividualPdfs(toArrayBuffer(stamped), [3, 3, 1]);
    expect(parts.map((entry) => entry.pageNumber)).toEqual([3, 3, 1]);
    expect(await anglesOf(parts[0].bytes)).toEqual([180]);
    expect(await anglesOf(parts[1].bytes)).toEqual([180]);
    expect(await anglesOf(parts[2].bytes)).toEqual([0]);
  });

  it('returns a loadable PDF when merging nothing and preserves source order', async () => {
    const emptyCreated = await PDFDocument.create();
    const emptySaved = await emptyCreated.save();
    const mergedNone = await mergePdfs([]);
    expect(pdfHeader(mergedNone)).toBe('%PDF-');
    expect((await PDFDocument.load(mergedNone)).getPageCount()).toBe(
      (await PDFDocument.load(emptySaved)).getPageCount(),
    );

    const first = await pdfWithRotations([90]);
    const second = await pdfWithRotations([180, 270]);
    const merged = await mergePdfs([toArrayBuffer(first), toArrayBuffer(second)]);
    expect(await anglesOf(merged)).toEqual([90, 180, 270]);
    expect(pdfHeader(merged)).toBe('%PDF-');
  });

  it('rejects a merge when a later buffer is not a PDF', async () => {
    await expect(
      mergePdfs([toArrayBuffer(sample), toArrayBuffer(new TextEncoder().encode('nope'))]),
    ).rejects.toThrow();
  });

  it('rejects reorder input with no integer page index inside the document', async () => {
    const buf = toArrayBuffer(sample);
    await expect(reorderAndRotatePdf(buf, [])).rejects.toThrow(
      'Select at least one valid page to export.',
    );
    await expect(
      reorderAndRotatePdf(buf, [
        { pageIndex: -1, rotationDegrees: 90 },
        { pageIndex: 4, rotationDegrees: 90 },
        { pageIndex: 1.2, rotationDegrees: 0 },
        { pageIndex: Number.NaN },
      ]),
    ).rejects.toThrow('Select at least one valid page to export.');
  });

  it('drops invalid reorder indices and applies only the remaining pages', async () => {
    const exported = await reorderAndRotatePdf(toArrayBuffer(sample), [
      { pageIndex: -1 },
      { pageIndex: 3, rotationDegrees: 90 },
      { pageIndex: 1.5 },
      { pageIndex: 99 },
    ]);
    const doc = await PDFDocument.load(exported);
    expect(doc.getPageCount()).toBe(1);
    expect(doc.getPage(0).getRotation().angle).toBe(90);
  });

  it('normalizes full-circle and extra-turn rotations and preserves negative multiples', async () => {
    const buf = toArrayBuffer(sample);
    const cases: { rotation: number; angle: number }[] = [
      { rotation: 0, angle: 0 },
      { rotation: 90, angle: 90 },
      { rotation: 180, angle: 180 },
      { rotation: 270, angle: 270 },
      { rotation: 360, angle: 0 },
      { rotation: 450, angle: 90 },
      { rotation: 720, angle: 0 },
      { rotation: -90, angle: -90 },
      { rotation: -450, angle: -90 },
    ];

    for (const entry of cases) {
      const bytes = await reorderAndRotatePdf(buf, [{ pageIndex: 0, rotationDegrees: entry.rotation }]);
      expect(await anglesOf(bytes), `rotation ${entry.rotation}`).toEqual([entry.angle]);
    }
  });

  it('rejects a rotation that is not a multiple of 90 degrees', async () => {
    await expect(
      reorderAndRotatePdf(toArrayBuffer(sample), [{ pageIndex: 0, rotationDegrees: 45 }]),
    ).rejects.toThrow(/multiple of 90/);
  });
});

describe('PDF engine round trips', () => {
  it('builds a 4-page sample whose pages stay readable after split and merge', async () => {
    const sample = await generateSamplePdf();
    expect(pdfHeader(sample)).toBe('%PDF-');
    const original = await PDFDocument.load(sample);
    expect(original.getPageCount()).toBe(4);
    expect(original.getPage(0).getWidth()).toBeCloseTo(595.28, 2);
    expect(original.getPage(0).getHeight()).toBeCloseTo(841.89, 2);

    const extracted = await splitPdf(toArrayBuffer(sample), [1, 2, 3, 4]);
    expect((await PDFDocument.load(extracted)).getPageCount()).toBe(4);
    expect((await PDFDocument.load(sample)).getPageCount()).toBe(4);

    const parts = await splitIntoIndividualPdfs(toArrayBuffer(sample));
    const merged = await mergePdfs(parts.map((part) => toArrayBuffer(part.bytes)));
    expect(await anglesOf(merged)).toEqual([0, 0, 0, 0]);
    expect((await PDFDocument.load(merged)).getPageCount()).toBe(4);
  });

  it('returns every page to 0 degrees after four quarter turns', async () => {
    let bytes = await generateSamplePdf();
    for (let turn = 0; turn < 4; turn++) {
      bytes = await reorderAndRotatePdf(toArrayBuffer(bytes), [
        { pageIndex: 0, rotationDegrees: 90 },
        { pageIndex: 1, rotationDegrees: 90 },
        { pageIndex: 2, rotationDegrees: 90 },
        { pageIndex: 3, rotationDegrees: 90 },
      ]);
    }
    expect(await anglesOf(bytes)).toEqual([0, 0, 0, 0]);
  });

  it('keeps rotation identity through merge and a reversed split', async () => {
    const left = await pdfWithRotations([90, 180]);
    const right = await pdfWithRotations([270]);
    const merged = await mergePdfs([toArrayBuffer(left), toArrayBuffer(right)]);
    expect(await anglesOf(merged)).toEqual([90, 180, 270]);

    const reversed = await splitPdf(toArrayBuffer(merged), [3, 1]);
    expect(await anglesOf(reversed)).toEqual([270, 90]);

    const identity = await reorderAndRotatePdf(toArrayBuffer(merged), [
      { pageIndex: 0, rotationDegrees: 0 },
      { pageIndex: 1 },
      { pageIndex: 2, rotationDegrees: 360 },
    ]);
    expect(await anglesOf(identity)).toEqual([90, 180, 270]);
  });
});
