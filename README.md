# Lawtics Studio

ניהול תיקים וניסוח מסמכים משפטיים בעזרת AI, לשופטים, עורכי דין ותובעים. Webapp רספונסיבי על Firebase, עם גישה מהמובייל (PWA).

- אפיון ומוקאפ: [docs/spec-link.md](docs/spec-link.md)
- הקמת סביבות Firebase: [docs/firebase-setup.md](docs/firebase-setup.md)
- הנחיות לפיתוח (גם ל-Claude Code): [CLAUDE.md](CLAUDE.md)

## מה יש בשלב 1 (תשתית)

| תחום | מה נבנה |
|---|---|
| מבנה | monorepo: `web` (Next.js, ייצוא סטטי), `functions` (Cloud Functions v2), כללי אבטחה ובדיקות |
| זהות | הרשמה בהזמנה בלבד (blocking function), אימות מייל, אימות דו-שלבי TOTP חובה, ניתוק אחרי 30 דקות ללא פעילות, מדיניות סיסמאות |
| ארגונים | יצירת ארגון (מנהל מערכת), הזמנות במייל, תפקידים (מנהל, שותף, עורך, צופה), השעיה, הגנה על המנהל האחרון |
| תיקים | פתיחת תיק, שיתוף מפורש לכל משתמש (חומות סיניות), הסרת גישה, רשימת "התיקים שלי" |
| אבטחה | Firestore ו-Storage rules עם 36 בדיקות באמולטור, App Check, CSP וכותרות אבטחה, יומן פעולות בצד השרת |
| פיתוח | CI (בדיקות + אמולטור), פריסה אוטומטית ל-dev וידנית ל-prod, סוכני Claude Code |

## הרצה מקומית

דרישות: Node 22, Java 25 (לאמולטורים של firebase-tools 16).

```bash
npm install
cp functions/.env.local.example functions/.env.local
printf 'NEXT_PUBLIC_USE_EMULATORS=true\nNEXT_PUBLIC_FIREBASE_PROJECT_ID=demo-lawtics\n' > web/.env.local
npm run build -w functions
npm run emulators      # טרמינל 1
npm run dev            # טרמינל 2 -> http://localhost:3000
```

ההרשמה הראשונה: גלשו ל-`/invite` והירשמו עם `admin@example.com` (מוגדר כמנהל מערכת ראשוני ב-`.env.local`).
קישור אימות המייל וקוד ה-SMS מופיעים בלוג של האמולטור. אחר כך:

```bash
FIREBASE_AUTH_EMULATOR_HOST=127.0.0.1:9099 GOOGLE_CLOUD_PROJECT=demo-lawtics \
  node scripts/grant-platform-admin.mjs admin@example.com
```

התנתקו והתחברו מחדש, ותופיע האפשרות "ארגונים" ליצירת הארגון הראשון.

> באמולטור הגורם השני הוא SMS, כי אמולטור ה-Auth לא תומך ב-TOTP. בסביבות אמיתיות משתמשים ב-TOTP בלבד.

## בדיקות

```bash
npm run typecheck && npm run lint
npm run test:functions   # יחידה
npm run test:rules       # כללי אבטחה
npm run test:e2e         # זרימה מלאה מול האמולטורים
```
