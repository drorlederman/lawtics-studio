import { call } from './firebase';

export interface ChannelStatus {
  enabled: boolean;
  botUsername: string;
  link: { name: string; expiresAt: number } | null;
}

export const channelStatus = call<Record<string, never>, ChannelStatus>('channelStatus');
export const createChannelLink = call<Record<string, never>, { url: string }>('createChannelLink');
export const revokeChannelLink = call<Record<string, never>, { ok: true }>('revokeChannelLink');
export const adminSetTelegram = call<{ enabled: boolean }, { ok: true; enabled: boolean; botUsername: string }>('adminSetTelegram');
export const setCaseMessaging = call<{ orgId: string; caseId: string; enabled: boolean }, { ok: true }>('setCaseMessaging');
