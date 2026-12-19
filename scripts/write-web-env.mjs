// כותב את הגדרות ה-Web של Firebase (מתוך `firebase apps:sdkconfig --json`) לקובץ env של Next.js.
// שימוש:  node scripts/write-web-env.mjs sdk.json web/.env.production.local
import { readFileSync, writeFileSync } from 'node:fs';

const [, , input, output] = process.argv;
const raw = JSON.parse(readFileSync(input, 'utf8'));
const result = raw.result ?? raw;
let cfg = result.sdkConfig;
if (!cfg && typeof result.fileContents === 'string') {
  const m = result.fileContents.match(/\{[\s\S]*\}/);
  cfg = m ? JSON.parse(m[0]) : null;
}
if (!cfg?.apiKey || !cfg?.appId) {
  console.error('Firebase web config not found in sdkconfig output');
  process.exit(1);
}

const env = {
  NEXT_PUBLIC_FIREBASE_API_KEY: cfg.apiKey,
  NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: cfg.authDomain,
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: cfg.projectId,
  NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET: cfg.storageBucket,
  NEXT_PUBLIC_FIREBASE_APP_ID: cfg.appId,
  NEXT_PUBLIC_USE_EMULATORS: 'false',
};
writeFileSync(
  output,
  Object.entries(env)
    .map(([k, v]) => `${k}=${v ?? ''}`)
    .join('\n') + '\n',
);
console.log(`Wrote ${output} for project ${cfg.projectId}`);
