// מגדיר את Identity Platform בפרויקט: אימות דו-שלבי TOTP, ומדיניות סיסמאות.
// שימוש:  GOOGLE_CLOUD_PROJECT=lawtics-studio-dev node scripts/configure-auth.mjs
import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';

initializeApp({ projectId: process.env.GOOGLE_CLOUD_PROJECT });

await getAuth()
  .projectConfigManager()
  .updateProjectConfig({
    multiFactorConfig: {
      state: 'ENABLED',
      providerConfigs: [{ state: 'ENABLED', totpProviderConfig: { adjacentIntervals: 1 } }],
    },
    passwordPolicyConfig: {
      enforcementState: 'ENFORCE',
      forceUpgradeOnSignin: true,
      constraints: {
        minLength: 12,
        requireLowercase: true,
        requireUppercase: false,
        requireNumeric: true,
        requireNonAlphanumeric: false,
      },
    },
    emailPrivacyConfig: { enableImprovedEmailPrivacy: true },
  });

console.log('Auth configured: TOTP MFA enabled, password policy enforced, email enumeration protection on.');
