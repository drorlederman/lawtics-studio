import Anthropic from '@anthropic-ai/sdk';
import { AnthropicVertex } from '@anthropic-ai/vertex-sdk';
import { logger } from 'firebase-functions/v2';
import { VERTEX_REGION } from '../config';
import { db } from './firebase';

/**
 * לקוח Claude משותף. הספק נבחר במסך הניהול (platformSettings/llm), בלי פריסה מחדש:
 * - vertex: Claude דרך Vertex AI באזור שהוגדר (ברירת המחדל, הנתונים נשארים באירופה)
 * - anthropic: ה-API של Anthropic, עם מפתח שנשמר ב-Secret Manager בשם ANTHROPIC_API_KEY
 * המפתח נקרא בזמן ריצה מ-Secret Manager, כדי שהפריסה לא תיכשל כשהסוד עדיין לא נוצר.
 */
export type Provider = 'vertex' | 'anthropic';
type Client = Pick<Anthropic, 'messages'>;

const projectId = () => process.env.GCLOUD_PROJECT ?? process.env.GCP_PROJECT ?? '';

// מטמון קצר: החזרה ל-Vertex (למשל משיקולי שמירת נתונים באירופה) תופסת בכל המופעים תוך כ-15 שניות
const PROVIDER_TTL_MS = 15_000;
// הלקוח הישיר נבנה מחדש מדי פעם, כדי שהחלפת מפתח (רוטציה או ביטול) תיקלט בלי פריסה
const ANTHROPIC_CLIENT_TTL_MS = 10 * 60_000;

let providerCache: { at: number; value: Provider } | null = null;
const clients: Partial<Record<Provider, Client>> = {};
let anthropicBuiltAt = 0;

export async function getProvider(): Promise<Provider> {
  if (providerCache && Date.now() - providerCache.at < PROVIDER_TTL_MS) return providerCache.value;
  const snap = await db.doc('platformSettings/llm').get().catch(() => null);
  const value: Provider = snap?.get('provider') === 'anthropic' ? 'anthropic' : 'vertex';
  providerCache = { at: Date.now(), value };
  return value;
}

export function clearProviderCache() {
  providerCache = null;
}

/** קריאת סוד מ-Secret Manager עם הטוקן של חשבון השירות של הפונקציה */
async function readSecret(name: string): Promise<string> {
  const tokenRes = await fetch(
    'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token',
    { headers: { 'Metadata-Flavor': 'Google' } },
  );
  if (!tokenRes.ok) throw new Error(`metadata token ${tokenRes.status}`);
  const { access_token } = (await tokenRes.json()) as { access_token: string };
  const res = await fetch(
    `https://secretmanager.googleapis.com/v1/projects/${projectId()}/secrets/${name}/versions/latest:access`,
    { headers: { authorization: `Bearer ${access_token}` } },
  );
  if (!res.ok) throw new Error(`secret ${name} not readable (${res.status}). Create it and grant Secret Accessor to the functions service account.`);
  const body = (await res.json()) as { payload?: { data?: string } };
  return Buffer.from(body.payload?.data ?? '', 'base64').toString('utf8').trim();
}

/** בדיקה שהמפתח קיים ונגיש לפני שמחליפים ספק, כדי לא להפיל את כל העיבוד */
export async function verifyAnthropicKey(): Promise<void> {
  const apiKey = await readSecret('ANTHROPIC_API_KEY');
  if (!apiKey.startsWith('sk-ant-')) throw new Error('ANTHROPIC_API_KEY does not look like an Anthropic API key');
  delete clients.anthropic;
}

export async function claude(): Promise<Client> {
  const provider = await getProvider();
  if (provider === 'anthropic' && Date.now() - anthropicBuiltAt > ANTHROPIC_CLIENT_TTL_MS) delete clients.anthropic;
  if (clients[provider]) return clients[provider]!;
  if (provider === 'anthropic') {
    const apiKey = await readSecret('ANTHROPIC_API_KEY');
    if (!apiKey) throw new Error('ANTHROPIC_API_KEY is empty');
    clients.anthropic = new Anthropic({ apiKey });
    anthropicBuiltAt = Date.now();
    logger.info('using Anthropic API');
  } else {
    clients.vertex = new AnthropicVertex({ projectId: projectId(), region: VERTEX_REGION.value() }) as unknown as Client;
  }
  return clients[provider]!;
}
