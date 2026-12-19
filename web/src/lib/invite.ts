const KEY = 'lawtics.inviteToken';

export const saveInviteToken = (t: string) => sessionStorage.setItem(KEY, t);
export const getInviteToken = () => (typeof window === 'undefined' ? null : sessionStorage.getItem(KEY));
export const clearInviteToken = () => sessionStorage.removeItem(KEY);

/** לאן לעבור אחרי שהכניסה הושלמה */
export const afterAuthPath = () => (getInviteToken() ? '/invite' : '/cases');
