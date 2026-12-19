'use client';

import {
  multiFactor,
  PhoneAuthProvider,
  PhoneMultiFactorGenerator,
  RecaptchaVerifier,
  type MultiFactorInfo,
  type MultiFactorResolver,
  type User,
} from 'firebase/auth';
import { firebase } from './firebase';

/**
 * גורם שני ב-SMS: משמש רק בפיתוח מקומי מול האמולטור, שלא תומך ב-TOTP.
 * הקודים מופיעים בלוג של האמולטור.
 */
let verifier: RecaptchaVerifier | null = null;
function getVerifier() {
  if (!verifier) {
    verifier = new RecaptchaVerifier(firebase().auth, 'recaptcha-container', { size: 'invisible' });
  }
  return verifier;
}

export async function startSmsEnrollment(user: User, phoneNumber: string) {
  const session = await multiFactor(user).getSession();
  return new PhoneAuthProvider(firebase().auth).verifyPhoneNumber({ phoneNumber, session }, getVerifier());
}

export async function finishSmsEnrollment(user: User, verificationId: string, code: string) {
  const cred = PhoneAuthProvider.credential(verificationId, code);
  await multiFactor(user).enroll(PhoneMultiFactorGenerator.assertion(cred), 'SMS (פיתוח)');
}

export async function startSmsSignIn(resolver: MultiFactorResolver, hint: MultiFactorInfo) {
  return new PhoneAuthProvider(firebase().auth).verifyPhoneNumber(
    { multiFactorHint: hint, session: resolver.session },
    getVerifier(),
  );
}

export async function finishSmsSignIn(resolver: MultiFactorResolver, verificationId: string, code: string) {
  const cred = PhoneAuthProvider.credential(verificationId, code);
  await resolver.resolveSignIn(PhoneMultiFactorGenerator.assertion(cred));
}
