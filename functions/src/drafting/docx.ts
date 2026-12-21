import {
  AlignmentType,
  BorderStyle,
  Document,
  Footer,
  Header,
  ImageRun,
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
import { imageSize } from './image';
import { DEFAULT_TEMPLATE, type DocTemplate } from './template';

export { imageSize };

/**
 * מסמך Word בעברית לפי תבנית הארגון. ברירת המחדל מהאפיון: A4, שוליים 2.54 ס"מ, David 12,
 * יישור לשני הצדדים, מספור סעיפים אוטומטי ורציף, "עמוד X מתוך Y".
 */
type Align = (typeof AlignmentType)[keyof typeof AlignmentType];

/** טיוטה לדוגמה (סינתטית) לתצוגה מקדימה של תבנית */
export const SAMPLE_DRAFT: Draft = {
  caption: {
    court: 'בית משפט השלום בתל אביב-יפו',
    caseNumber: 'ת"א 12345-01-26',
    extraLines: [],
    sideA: [{ label: 'התובעת', name: 'חברה לדוגמה בע"מ', details: ['באמצעות ב"כ עו"ד ישראל ישראלי'] }],
    sideB: [{ label: 'הנתבע', name: 'פלוני אלמוני', details: [] }],
  },
  title: 'כתב תביעה (מסמך לדוגמה)',
  intro: ['זהו מסמך לדוגמה שמציג את תבנית המשרד: גופן, ריווח, מספור, כותרת עליונה ותחתונה.'],
  sections: [
    { heading: 'הצדדים', paragraphs: ['התובעת היא חברה פרטית הרשומה בישראל.', 'הנתבע הוא אדם פרטי.'] },
    { heading: 'העובדות', paragraphs: ['בין הצדדים נכרת הסכם.', 'הנתבע לא עמד בהתחייבויותיו לפי ההסכם.', 'מכאן התביעה.'] },
  ],
  signature: { name: 'ישראל ישראלי', title: 'עו"ד', role: 'ב"כ התובעת' },
  citations: [],
  openIssues: [],
};

export async function buildDocx(d: Draft, t: DocTemplate = DEFAULT_TEMPLATE): Promise<Buffer> {
  const FONT = t.font;
  const SIZE = t.fontSize * 2; // חצאי נקודה
  const LINE = Math.round(240 * t.lineSpacing);
  const font = { ascii: FONT, hAnsi: FONT, cs: FONT };

  const run = (text: string, opts: Partial<IRunOptions> = {}) =>
    new TextRun({ text, rightToLeft: true, font, size: SIZE, sizeComplexScript: SIZE, ...opts });

  const para = (children: TextRun[], opts: { align?: Align; after?: number; numbered?: boolean; keepNext?: boolean } = {}) =>
    new Paragraph({
      bidirectional: true,
      alignment: opts.align ?? AlignmentType.BOTH,
      spacing: { after: opts.after ?? 120, line: LINE },
      keepNext: opts.keepNext,
      ...(opts.numbered ? { numbering: { reference: 'sections', level: 0 } } : {}),
      children,
    });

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
          size: SIZE + 4,
          sizeComplexScript: SIZE + 4,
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

  // נייר מכתבים: לוגו ושורות כותרת בראש כל עמוד
  const headerAlign = { start: AlignmentType.START, center: AlignmentType.CENTER, end: AlignmentType.END }[t.header.align];
  const headerChildren: Paragraph[] = [];
  if (t.header.logo) {
    const data = Buffer.from(t.header.logo.data, 'base64');
    const size = imageSize(data);
    const widthPx = Math.round((t.header.logo.widthMm / 25.4) * 96);
    const maxHeightPx = Math.round((40 / 25.4) * 96); // עד 4 ס"מ גובה
    const ratio = size && size.width > 0 ? size.height / size.width : 1 / 3;
    const heightPx = Math.min(maxHeightPx, Math.max(1, Math.round(widthPx * ratio)));
    headerChildren.push(
      new Paragraph({
        bidirectional: true,
        alignment: headerAlign,
        spacing: { after: 60 },
        children: [
          new ImageRun({
            type: t.header.logo.contentType === 'image/png' ? 'png' : 'jpg',
            data,
            transformation: { width: widthPx, height: heightPx },
            altText: { title: 'לוגו', description: 'לוגו המשרד', name: 'logo' },
          }),
        ],
      }),
    );
  }
  t.header.lines.forEach((l, i) =>
    headerChildren.push(
      new Paragraph({
        bidirectional: true,
        alignment: headerAlign,
        spacing: { after: 0 },
        children: [run(l, i === 0 ? { bold: true, boldComplexScript: true } : { size: SIZE - 4, sizeComplexScript: SIZE - 4 })],
      }),
    ),
  );
  if (headerChildren.length && t.header.rule) {
    headerChildren.push(
      new Paragraph({ border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: '999999', space: 4 } }, spacing: { after: 120 }, children: [] }),
    );
  }

  const footerChildren: Paragraph[] = [];
  if (t.footer.text) {
    footerChildren.push(
      new Paragraph({ bidirectional: true, alignment: AlignmentType.CENTER, children: [run(t.footer.text, { size: 18, sizeComplexScript: 18 })] }),
    );
  }
  if (t.footer.pageNumbers) {
    footerChildren.push(
      new Paragraph({
        bidirectional: true,
        alignment: AlignmentType.CENTER,
        children: [run('', { children: ['עמוד ', PageNumber.CURRENT, ' מתוך ', PageNumber.TOTAL_PAGES], size: 20, sizeComplexScript: 20 })],
      }),
    );
  }

  const margin = convertMillimetersToTwip(t.marginMm);
  const doc = new Document({
    creator: 'Lawtics Studio',
    title: d.title,
    styles: {
      default: {
        document: {
          run: { font, size: SIZE, sizeComplexScript: SIZE, rightToLeft: true, language: { bidirectional: 'he-IL' } },
          // פסקה חדשה שמקלידים ב-Word תהיה גם היא מימין לשמאל ומיושרת לשני הצדדים
          paragraph: { alignment: AlignmentType.BOTH, spacing: { after: 120, line: LINE } },
        },
      },
      paragraphStyles: [
        {
          id: 'Normal',
          name: 'Normal',
          quickFormat: true,
          run: { font, size: SIZE, sizeComplexScript: SIZE, rightToLeft: true },
          paragraph: { alignment: AlignmentType.BOTH, spacing: { after: 120, line: LINE } },
        },
        {
          id: 'LawHeading',
          name: 'Law Heading',
          basedOn: 'Normal',
          next: 'Normal',
          quickFormat: true,
          run: { bold: true, boldComplexScript: true, font, size: SIZE, sizeComplexScript: SIZE, rightToLeft: true },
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
              format: t.numbering === 'hebrew' ? LevelFormat.HEBREW1 : LevelFormat.DECIMAL,
              text: '%1.',
              alignment: AlignmentType.START,
              style: {
                run: { font, size: SIZE, sizeComplexScript: SIZE, rightToLeft: true },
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
        ...(headerChildren.length ? { headers: { default: new Header({ children: headerChildren }) } } : {}),
        ...(footerChildren.length ? { footers: { default: new Footer({ children: footerChildren }) } } : {}),
        children: body,
      },
    ],
  });
  return Packer.toBuffer(doc);
}
