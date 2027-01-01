# הקמת סביבות Firebase

שתי סביבות נפרדות: `lawtics-studio` (פיתוח, קיים) ו-`lawtics-studio-prod` (ייצור, עוד לא נוצר). השמות ב-`.firebaserc`.
לכל סביבה:

## 1. פרויקט ושירותים

1. יוצרים פרויקט ב-[Firebase Console](https://console.firebase.google.com) ומעבירים לתוכנית **Blaze** (נדרש ל-Functions, Identity Platform ו-App Check).
2. **Authentication** > משדרגים ל-**Identity Platform** (נדרש להרשמה בהזמנה ולאימות דו-שלבי).
   - Sign-in method: מפעילים Email/Password.
   - Settings > Authorized domains: מוסיפים את דומיין האפליקציה.
3. **Firestore**: יוצרים מסד במצב production, באזור `me-west1` (תל אביב).
4. **Storage**: יוצרים bucket באותו אזור.
5. **App Check**: רושמים את אפליקציית ה-web עם reCAPTCHA Enterprise, ומעבירים לאכיפה ל-Firestore, Storage ו-Functions אחרי שהאפליקציה עובדת.
6. מוסיפים Web App ומעתיקים את ההגדרות (apiKey, authDomain, projectId, storageBucket, appId).

## 2. הגדרות זהות

```bash
gcloud auth application-default login
GOOGLE_CLOUD_PROJECT=lawtics-studio node scripts/configure-auth.mjs
```

מפעיל TOTP, מדיניות סיסמאות (12 תווים לפחות) והגנה מפני חשיפת מיילים קיימים.

## 3. שליחת מיילים (הזמנות)

מתקינים את התוסף **Trigger Email from Firestore** על האוסף `mail`, עם שרת SMTP של הארגון.
בלי התוסף ההזמנה עדיין נוצרת, והמנהל מקבל קישור להעביר ידנית.

## 4. פריסה מ-GitHub

ב-GitHub > Settings > Environments יוצרים `dev` ו-`prod` (ב-prod מגדירים required reviewers), ובכל אחת משתנים (Variables):

| משתנה | ערך |
|---|---|
| `FIREBASE_PROJECT_ID`, `FIREBASE_API_KEY`, `FIREBASE_AUTH_DOMAIN`, `FIREBASE_STORAGE_BUCKET`, `FIREBASE_APP_ID` | מהגדרות ה-Web App |
| `RECAPTCHA_SITE_KEY` | מפתח reCAPTCHA Enterprise |
| `APP_URL` | כתובת האפליקציה, לקישורי הזמנה |
| `BOOTSTRAP_ADMIN_EMAILS` | המייל של מנהל המערכת הראשון |
| `GCP_WORKLOAD_IDENTITY_PROVIDER`, `GCP_DEPLOY_SERVICE_ACCOUNT` | Workload Identity Federation לחשבון שירות עם הרשאות Firebase Admin (בלי מפתח JSON) |

לבסוף מגדירים משתנה ברמת הריפו `DEPLOY_ENABLED=true`. עד אז הפריסה האוטומטית מדולגת.

## 5. מנהל המערכת הראשון

1. נרשמים לאפליקציה עם המייל שב-`BOOTSTRAP_ADMIN_EMAILS` (דרך `/invite`), מאמתים מייל ומגדירים אימות דו-שלבי.
2. `GOOGLE_CLOUD_PROJECT=lawtics-studio node scripts/grant-platform-admin.mjs <email>`
3. נכנסים מחדש, ויוצרים את הארגון הראשון במסך "ארגונים".

## 6. גיבוי

מדיניות הפרטיות מתחייבת לגיבוי יומי שנשמר 14 יום. הבדיקה וההגדרה בסקריפט אחד, ב-Cloud Shell בחשבון בעלים:

```bash
bash scripts/backup-drill.sh lawtics-studio
```

הסקריפט יוצר תזמון גיבוי אם אין, מפעיל Object Versioning על ה-bucket, ומשחזר את הגיבוי האחרון למסד זמני כדי לוודא שהשחזור עובד (ספירות בלבד, בלי תוכן). המסד הזמני נמחק בסוף. מומלץ להריץ פעם ברבעון.

שחזור אמיתי אחרי תקלה: `gcloud firestore databases restore --source-backup=<backup> --destination-database=<db חדש>`, ואחר כך מעבירים את האפליקציה למסד החדש או מעתיקים ממנו את הרשומות הנדרשות.

## CORS ל-Storage

הורדת מסמכים מהדפדפן (`getBlob`) דורשת הגדרת CORS על ה-bucket. פעם אחת לכל סביבה:

```bash
gcloud storage buckets update gs://lawtics-studio.firebasestorage.app --cors-file=storage.cors.json
```

## הרשאות חד-פעמיות לעיבוד מסמכים

חשבון הפריסה לא יכול לשנות IAM ולא להפעיל ממשקי API, ולכן את אלה מריצים פעם אחת ב-Cloud Shell (מחליפים את מספר הפרויקט):

```bash
P=lawtics-studio; N=626703065046
gcloud services enable documentai.googleapis.com aiplatform.googleapis.com --project $P
# כללי Storage שבודקים את Firestore (הרשאה לתיק)
gcloud projects add-iam-policy-binding $P --member=serviceAccount:service-$N@gcp-sa-firebasestorage.iam.gserviceaccount.com --role=roles/firebaserules.firestoreServiceAgent --condition=None
# טריגרים של Firestore (Eventarc)
gcloud projects add-iam-policy-binding $P --member=serviceAccount:service-$N@gcp-sa-pubsub.iam.gserviceaccount.com --role=roles/iam.serviceAccountTokenCreator --condition=None
for R in run.invoker eventarc.eventReceiver documentai.editor aiplatform.user; do
  gcloud projects add-iam-policy-binding $P --member=serviceAccount:$N-compute@developer.gserviceaccount.com --role=roles/$R --condition=None
done
```

בנוסף, ב-Vertex AI Model Garden מפעילים את Claude Haiku 5.5, את Claude Opus 5.5 ואת Claude Opus 5.6.

### הפעלת Claude Opus 5.6 (ניסוח, עריכה וניתוח סגנון)

Google מחזירה 403 (`requires data sharing`) עד שמפעילים בפרויקט שיתוף נתונים. המשמעות: הטקסט שנשלח למודל והתשובות נשמרים 30 יום, ול-Anthropic יש גישה אליהם. עד ההפעלה המערכת ממשיכה לכתוב עם Opus 5.5 (`FALLBACK_MODEL`), וביומן נרשם `draft model is not enabled, falling back`.

1. ב-Model Garden מאשרים את Advanced AI Safety Addendum לפרויקט.
2. ב[כרטיס המודל](https://console.cloud.google.com/agent-platform/publishers/anthropic/model-garden/claude-opus-5-6) לוחצים Enable ומאשרים את התנאים.
3. שולחים `setPublisherModelConfig` עבור `claude-opus-5-6` במיקום `eu`, עם `publisherModelConfig.dataSharingEnabledProvider` = `ANTHROPIC` ו-`updateMask` = `dataSharingEnabledProvider` ([התיעוד](https://platform.claude.com/docs/en/build-with-claude/claude-models-on-google-cloud/google-managed)).

כדי להישאר עם Opus 5.5 בכוונה, מגדירים ב-GitHub את המשתנה `DRAFT_MODEL` לערך `claude-opus-5-5`. ההשחרה לספרייה הכללית (`REDACT_MODEL`) נשארת עם Opus 5.5.

## ניקוי מונים של יומן הפעולות (TTL)

מוני איחוד הצפיות והתקרה לכל משתמש נשמרים ב-`orgs/{orgId}/auditThrottle` עם שדה `expireAt`. פקודה חד-פעמית שמפעילה מחיקה אוטומטית שלהם (היומן עצמו לא נמחק):

```bash
gcloud firestore fields ttls update expireAt --collection-group=auditThrottle --enable-ttl --project=lawtics-studio
```

## מגבלה ידועה ביומן

צפייה והורדה נרשמות כשהן נעשות דרך האפליקציה (הלקוח רושם ביומן לפני ההורדה, ולא מוריד אם הרישום נכשל). משתמש עם גישה לתיק שקורא ל-Storage ישירות, בלי האפליקציה, לא נרשם. לתיעוד בלתי תלוי אפשר להפעיל ב-Google Cloud את Data Access audit logs של Cloud Storage (IAM & Admin > Audit Logs > Google Cloud Storage > Data Read).

## עבודה בטלגרם

הבוט כבוי עד שמנהל מערכת מפעיל אותו. פעם אחת לכל סביבה:

1. בטלגרם, אצל `@BotFather`: שולחים `/newbot`, בוחרים שם ומקבלים טוקן. מומלץ גם `/setjoingroups` ולבחור Disable (הבוט ממילא מתעלם מקבוצות).
2. שומרים את הטוקן ב-Secret Manager (הפקודה מבקשת את הטוקן בלי להציג אותו ובלי לשמור אותו בהיסטוריה), ומאפשרים לפונקציות לקרוא אותו:

```bash
P=lawtics-studio; N=626703065046
read -rs T && printf %s "$T" | gcloud secrets create TELEGRAM_BOT_TOKEN --data-file=- --project=$P; unset T
gcloud secrets add-iam-policy-binding TELEGRAM_BOT_TOKEN --project=$P \
  --member=serviceAccount:$N-compute@developer.gserviceaccount.com --role=roles/secretmanager.secretAccessor
```

3. באתר, "עבודה בטלגרם" > "הפעלת הבוט". הפעולה רושמת את כתובת ה-webhook אצל טלגרם. אחרי החלפת טוקן לוחצים "הגדרה מחדש".

כל משתמש מחבר את הטלגרם שלו באותו דף (קישור חד-פעמי, תקף 10 דקות; החיבור תקף 30 יום). אחראי התיק מאשר כל תיק בנפרד בלשונית השיתוף. "כיבוי הבוט" עוצר מיד קבלה ושליחה לכולם.

## שימוש בבוט בלי חשבון, ומכסות

- **ברירת מחדל:** בכל חודש מסמך אחד, 3 סבבי תיקונים ו-20 קבצים, תקרת עלות של $3 בחודש למשתמש ו-$10 ביום לכל המשתמשים בניסיון יחד. משנים במסך "פעילות ומכסות" (מנהל מערכת), ושם גם מכבים את האפשרות.
- **איפוס:** המכסה מתאפסת בתחילת כל חודש קלנדרי (לפי UTC). מה שנקנה בתשלום ולא נוצל לא מתאפס.
- **מכסה אישית:** באותו מסך, לכל משתמש. שדה ריק = ברירת המחדל, 0 = חסום.
- **פתיחת חשבון מהבוט** דורשת מייל עם קוד, ולכן הסוד `SMTP_URL` חייב להיות מוגדר. המסך מתריע אם הוא חסר.
- **סיום ניסיון:** מי שפתח חשבון דרך הבוט נשאר במכסת הניסיון עד שמנהל המערכת לוחץ "סיום הניסיון". אין עדיין תשלום אוטומטי.
- **פרטיות:** הפונקציות `adminTraffic` ו-`adminUserTraffic` מחזירות מספרים, סוגים, גדלים ותאריכים בלבד. אין להוסיף להן שמות או תוכן.
- **מחיקה:** מרחב אנונימי נמחק ב-`/delete`, או אחרי 30 יום בלי שימוש.

## תשלום באתר

- **מחירים:** במסך "פעילות ומכסות". תוכנית בלי מחיר לא נמכרת.
- **ספק הסליקה עוד לא מחובר.** כדי לחבר ספק מממשים את `PaymentProvider` ב-`functions/src/billing/provider.ts` (פתיחת תשלום, אימות הודעה, ביטול), ומפתחות הספק נשמרים ב-Secret Manager. עד אז אין כפתורי קנייה ו-`paymentWebhook` מחזיר 404.
- **חיובים חריגים** (סכום שונה, תשלום כפול, חיוב אחרי ביטול) מופיעים באותו מסך לבדיקה. את ההחזר עושים אצל הספק.
- לפני שפותחים מכירה צריך דף תנאי רכישה וביטול באתר.
