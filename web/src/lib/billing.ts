import { call } from './firebase';
import type { Unit } from './platform';

export interface Plan extends Record<Unit, number> {
  id: 'pack' | 'monthly';
  name: string;
  priceIls: number | null;
}
export interface BillingStatus {
  open: boolean;
  eligible: boolean;
  plans: Plan[];
  left: Record<Unit, number | null> | null;
  subscription: { name: string; priceIls: number; status: 'active' | 'failed' | 'canceled' } | null;
  payments: { name: string; amountIls: number; status: 'paid' | 'refunded'; at: number | null }[];
}

export const billingStatus = call<Record<string, never>, BillingStatus>('billingStatus');
export const startCheckout = call<{ planId: Plan['id'] }, { url: string }>('startCheckout');
export const cancelSubscription = call<Record<string, never>, { ok: true }>('cancelSubscription');
export const adminCancelSubscription = call<{ uid: string }, { ok: true }>('adminCancelSubscription');
export const adminResolvePayment = call<{ id: string }, { ok: true }>('adminResolvePayment');
export const adminGetPlans = call<Record<string, never>, { open: boolean; plans: Plan[] }>('adminGetPlans');
export const adminSetPlans = call<Record<Plan['id'], Omit<Plan, 'id'>>, { ok: true }>('adminSetPlans');

export const fmtIls = (n: number) => n.toLocaleString('he-IL', { style: 'currency', currency: 'ILS', minimumFractionDigits: Number.isInteger(n) ? 0 : 2 });
