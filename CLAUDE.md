# Lawtics Studio

אפליקציית web (רספונסיבית, PWA) לניהול תיקים וניסוח מסמכים משפטיים בעברית, על Firebase.
שלושה נתיבים: שיפוטי, עריכת דין פרטית, תביעה משטרתית. האפיון המלא: docs/spec-link.md.

## מבנה

- `web/`: Next.js (App Router, ייצוא סטטי ל-Firebase Hosting), React, TypeScript. RTL מלא.
- `functions/`: Cloud Functions v2 (TypeScript). כל פעולה רגישה עוברת כאן.
- `firestore.rules`, `storage.rules`: כללי אבטחה. `tests/rules/`: בדיקות שלהם באמולטור.
- `tests/e2e/flow.mjs`: זרימה מקצה לקצה מול האמולטורים.
- `.claude/agents/`: סוכני משנה לפיתוח.

## עקרונות שאסור לשבור

1. **חומות סיניות**: גישה לתיק רק דרך `orgs/{orgId}/cases/{caseId}/access/{uid}`. תפקיד בארגון (גם admin) לא נותן גישה לתיק.
2. **אימות דו-שלבי חובה**: כללי האבטחה והפונקציות דורשים `email_verified` ו-`firebase.sign_in_second_factor`.
3. **הרשמה בהזמנה בלבד**: הפונקציה `beforeCreate` חוסמת הרשמה בלי הזמנה בתוקף.
4. **שום מפתח רגיש בצד הלקוח**: קריאות ל-AI ולנבו רק מ-Cloud Functions, מפתחות ב-Secret Manager.
5. **יומן פעולות**: כל שינוי הרשאות נכתב ל-`orgs/{orgId}/audit` מתוך הטרנזקציה, ורק מהשרת.
6. **אין מסמכים אמיתיים בריפו**: מסמכי דוגמה כוללים פרטים מזהים. לא מעלים אותם לגיט, גם לא כ-fixtures.

## פקודות

```bash
npm install
npm run typecheck && npm run lint
npm run test:functions      # בדיקות יחידה לפונקציות
npm run test:rules          # כללי אבטחה באמולטור (דורש Java 25 עם firebase-tools 16)
npm run test:e2e            # זרימה מלאה; דורש functions/.env.local (העתקה מ-.env.local.example)
npm run emulators           # כל האמולטורים
npm run dev                 # web על localhost:3000 (עם NEXT_PUBLIC_USE_EMULATORS=true ב-web/.env.local)
```

## כשמשנים כללי אבטחה או הרשאות

- כל שינוי ב-`firestore.rules`/`storage.rules` מלווה בבדיקה חיובית ושלילית ב-`tests/rules/`.
- הפעילו את הסוכן `firebase-rules-reviewer` לפני PR שנוגע בהרשאות.
- לוגיקת תפקידים משותפת ב-`functions/src/lib/roles.ts`; שמרו אותה מסונכרנת עם הכללים.

## שפה

ממשק המשתמש, הודעות שגיאה ותיעוד למשתמש בעברית. קוד, שמות משתנים ו-commits באנגלית.
