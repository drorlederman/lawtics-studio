import {
  AlignmentType,
  Document,
  Footer,
  LevelFormat,
  Packer,
  PageNumber,
  Paragraph,
  TextRun,
  UnderlineType,
  convertMillimetersToTwip,
  type IRunOptions,
} from 'docx';
import type { Draft } from './schema';

/**
 * מסמך Word בעברית לפי תבנית ברירת המחדל מהאפיון:
 * A4, שוליים 2.54 ס"מ, David 12, יישור לשני הצדדים, מספור סעיפים אוטומטי ורציף, "עמוד X מתוך Y".
 */
const FONT = 'David';
const SIZE = 24; // חצאי נקודה

const run = (text: string, opts: Partial<IRunOptions> = {}) =>
  new TextRun({ text, rightToLeft: true, font: { ascii: FONT, hAnsi: FONT, cs: FONT }, size: SIZE, sizeComplexScript: SIZE, ...opts });

const para = (
  children: TextRun[],
  opts: { align?: (typeof AlignmentType)[keyof typeof AlignmentType]; after?: number; numbered?: boolean; keepNext?: boolean } = {},
) =>
  new Paragraph({
    bidirectional: true,
    alignment: opts.align ?? AlignmentType.BOTH,
    spacing: { after: opts.after ?? 120, line: 360 },
    keepNext: opts.keepNext,
    ...(opts.numbered ? { numbering: { reference: 'sections', level: 0 } } : {}),
    children,
  });

export async function buildDocx(d: Draft): Promise<Buffer> {
  const body: Paragraph[] = [];
  const c = d.caption;

  const courtLine = [c.court, c.caseNumber].filter(Boolean).join('    ');
  if (courtLine) body.push(para([run(courtLine, { bold: true, boldComplexScript: true })], { align: AlignmentType.START }));
  for (const l of c.extraLines) body.push(para([run(l)], { align: AlignmentType.START, after: 0 }));
  body.push(para([], { after: 120 }));

  const side = (parties: Draft['caption']['sideA']) => {
    for (const p of parties) {
      body.push(para([run(`${p.label}:  `), run(p.name, { bold: true, boldComplexScript: true })], { align: AlignmentType.START, after: 0 }));
      for (const l of p.details) body.push(para([run(l)], { align: AlignmentType.START, after: 0 }));
      body.push(para([], { after: 60 }));
    }
  };
  side(c.sideA);
  if (c.sideB.length) {
    body.push(para([run('- נ ג ד -', { bold: true, boldComplexScript: true })], { align: AlignmentType.CENTER, after: 120 }));
    side(c.sideB);
  }

  body.push(
    para(
      [
        run(d.title, {
          bold: true,
          boldComplexScript: true,
          underline: { type: UnderlineType.SINGLE },
          size: 28,
          sizeComplexScript: 28,
        }),
      ],
      { align: AlignmentType.CENTER, after: 240 },
    ),
  );
  for (const p of d.intro) body.push(para([run(p)]));
  for (const s of d.sections) {
    if (s.heading) body.push(new Paragraph({ style: 'LawHeading', bidirectional: true, children: [run(s.heading, { bold: true, boldComplexScript: true })] }));
    for (const p of s.paragraphs) body.push(para([run(p)], { numbered: true }));
  }

  body.push(para([], { after: 360 }));
  body.push(para([run(d.signature.name, { bold: true, boldComplexScript: true }), run(d.signature.title ? `, ${d.signature.title}` : '')], { align: AlignmentType.END, after: 0 }));
  if (d.signature.role) body.push(para([run(d.signature.role)], { align: AlignmentType.END }));

  const margin = convertMillimetersToTwip(25.4);
  const doc = new Document({
    creator: 'Lawtics Studio',
    title: d.title,
    styles: {
      default: {
        document: {
          run: { font: { ascii: FONT, hAnsi: FONT, cs: FONT }, size: SIZE, sizeComplexScript: SIZE, rightToLeft: true, language: { bidirectional: 'he-IL' } },
          // פסקה חדשה שמקלידים ב-Word תהיה גם היא מימין לשמאל ומיושרת לשני הצדדים
          paragraph: { alignment: AlignmentType.BOTH, spacing: { after: 120, line: 360 } },
        },
      },
      paragraphStyles: [
        {
          id: 'Normal',
          name: 'Normal',
          quickFormat: true,
          run: { font: { ascii: FONT, hAnsi: FONT, cs: FONT }, size: SIZE, sizeComplexScript: SIZE, rightToLeft: true },
          paragraph: { alignment: AlignmentType.BOTH, spacing: { after: 120, line: 360 } },
        },
        {
          id: 'LawHeading',
          name: 'Law Heading',
          basedOn: 'Normal',
          next: 'Normal',
          quickFormat: true,
          run: { bold: true, boldComplexScript: true, font: { ascii: FONT, hAnsi: FONT, cs: FONT }, size: SIZE, sizeComplexScript: SIZE, rightToLeft: true },
          paragraph: { keepNext: true, outlineLevel: 1, alignment: AlignmentType.START },
        },
      ],
    },
    numbering: {
      config: [
        {
          reference: 'sections',
          levels: [
            {
              level: 0,
              format: LevelFormat.DECIMAL,
              text: '%1.',
              alignment: AlignmentType.START,
              style: {
                run: { font: { ascii: FONT, hAnsi: FONT, cs: FONT }, size: SIZE, sizeComplexScript: SIZE, rightToLeft: true },
                paragraph: { indent: { start: 567, hanging: 567 } },
              },
            },
          ],
        },
      ],
    },
    sections: [
      {
        properties: {
          page: {
            size: { width: 11906, height: 16838 }, // A4 מדויק
            margin: { top: margin, bottom: margin, left: margin, right: margin },
          },
        },
        footers: {
          default: new Footer({
            children: [
              new Paragraph({
                bidirectional: true,
                alignment: AlignmentType.CENTER,
                children: [run('', { children: ['עמוד ', PageNumber.CURRENT, ' מתוך ', PageNumber.TOTAL_PAGES], size: 20, sizeComplexScript: 20 })],
              }),
            ],
          }),
        },
        children: body,
      },
    ],
  });
  return Packer.toBuffer(doc);
}
