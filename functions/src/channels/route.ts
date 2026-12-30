import { DOC_TYPES } from '../documents/doctypes';

export type Route = 'draft' | 'edit' | 'ask' | 'unclear';

/** מיון לפי מילים, במקום המודל באמולטור */
export function keywordRoute(text: string, hasFile: boolean): Route {
  // בלי \b: הוא לא מזהה גבולות מילה בעברית
  const editWord = /(^|[\s,.])(ו?ת?תקן|ו?תתקני?|לתקן|תקני|תקנו|תיקון|תיקונים|שנה|שני|שנו|תשנה|תשני|לשנות|הוסף|הוסיפי|הוסיפו|תוסיף|תוסיפי|להוסיף|מחק|מחקי|מחקו|תמחק|תמחקי|למחוק|החלף|תחליף|תחליפי|להחליף|קצר|תקצר|לקצר)(?=$|[\s,.:])/;
  if (hasFile && editWord.test(text)) return 'edit';
  const draftWord = /(^|[\s,.])(נסח|נסחי|תנסח|תנסחי|לנסח|הכן|תכין|תכיני|להכין|כתוב|כתבי|תכתוב|תכתבי|לכתוב|צריך|צריכה)(?=$|[\s,.:])/;
  const question = /^\s*(מי|מה|מטעם|מדוע|למה|איך|כמה|מתי|האם|איזה|איזו|אילו|איפה|היכן|ממתי|ממי|למי|על מה|על מי|לפי מה)(?=$|[\s,?])/;
  if (question.test(text) && !draftWord.test(text)) return 'ask';
  const type = Object.values(DOC_TYPES).flat().some((t) => t !== 'אחר' && text.includes(t));
  return draftWord.test(text) || type ? 'draft' : 'unclear';
}
