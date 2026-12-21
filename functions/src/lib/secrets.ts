/**
 * קריאת סודות מ-Secret Manager בזמן ריצה, עם הטוקן של חשבון השירות של הפונקציה.
 * בזמן ריצה ולא בפריסה, כדי שהפריסה לא תיכשל כשסוד עוד לא נוצר (למשל SMTP לפני שנבחר ספק).
 */

export const projectId = () => process.env.GCLOUD_PROJECT ?? JSON.parse(process.env.FIREBASE_CONFIG ?? '{}').projectId;

export class SecretMissingError extends Error {}

async function token(): Promise<string> {
  const res = await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', {
    headers: { 'Metadata-Flavor': 'Google' },
  });
  if (!res.ok) throw new Error(`metadata token ${res.status}`);
  return ((await res.json()) as { access_token: string }).access_token;
}

export async function readSecret(name: string): Promise<string> {
  const res = await fetch(`https://secretmanager.googleapis.com/v1/projects/${projectId()}/secrets/${name}/versions/latest:access`, {
    headers: { authorization: `Bearer ${await token()}` },
  });
  if (res.status === 404) throw new SecretMissingError(`secret ${name} does not exist`);
  if (!res.ok) throw new Error(`secret ${name} not readable (${res.status}). Create it and grant Secret Accessor to the functions service account.`);
  const body = (await res.json()) as { payload?: { data?: string } };
  return Buffer.from(body.payload?.data ?? '', 'base64').toString('utf8').trim();
}
