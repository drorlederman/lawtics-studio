'use client';

import { getApp, getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import { initializeAppCheck, ReCaptchaEnterpriseProvider } from 'firebase/app-check';
import { connectAuthEmulator, getAuth, type Auth } from 'firebase/auth';
import { connectFirestoreEmulator, getFirestore, type Firestore } from 'firebase/firestore';
import { connectFunctionsEmulator, getFunctions, httpsCallable, type Functions } from 'firebase/functions';
import { connectStorageEmulator, getStorage, type FirebaseStorage } from 'firebase/storage';

export const useEmulators = process.env.NEXT_PUBLIC_USE_EMULATORS === 'true';

const firebaseConfig = {
  apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY || 'demo-key',
  authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN,
  projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || 'demo-lawtics',
  storageBucket: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || 'demo-lawtics.appspot.com',
  appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID,
};

interface Services {
  app: FirebaseApp;
  auth: Auth;
  db: Firestore;
  storage: FirebaseStorage;
  functions: Functions;
}

let services: Services | null = null;

/** אתחול עצל: רק בדפדפן, ופעם אחת. */
export function firebase(): Services {
  if (services) return services;
  const app = getApps().length ? getApp() : initializeApp(firebaseConfig);

  const siteKey = process.env.NEXT_PUBLIC_RECAPTCHA_SITE_KEY;
  if (siteKey && typeof window !== 'undefined') {
    if (process.env.NODE_ENV !== 'production') {
      // טוקן debug לפיתוח מקומי; יש לרשום אותו בקונסולת App Check
      (self as unknown as { FIREBASE_APPCHECK_DEBUG_TOKEN?: boolean }).FIREBASE_APPCHECK_DEBUG_TOKEN = true;
    }
    initializeAppCheck(app, {
      provider: new ReCaptchaEnterpriseProvider(siteKey),
      isTokenAutoRefreshEnabled: true,
    });
  }

  const auth = getAuth(app);
  auth.languageCode = 'he';
  const db = getFirestore(app);
  const storage = getStorage(app);
  const functions = getFunctions(app, process.env.NEXT_PUBLIC_FUNCTIONS_REGION || 'me-west1');

  if (useEmulators) {
    connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
    // אמולטור ה-Auth לא תומך ב-TOTP; בפיתוח מקומי הגורם השני הוא SMS עם קוד מהאמולטור
    auth.settings.appVerificationDisabledForTesting = true;
    connectFirestoreEmulator(db, '127.0.0.1', 8080);
    connectStorageEmulator(storage, '127.0.0.1', 9199);
    connectFunctionsEmulator(functions, '127.0.0.1', 5001);
  }

  services = { app, auth, db, storage, functions };
  return services;
}

/** קריאה לפונקציית שרת עם טיפוסים */
export function call<Req, Res>(name: string, opts?: { timeout?: number }) {
  return async (data: Req): Promise<Res> => {
    const fn = httpsCallable<Req, Res>(firebase().functions, name, opts);
    const res = await fn(data);
    return res.data;
  };
}
