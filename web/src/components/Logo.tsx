/** לוגו Lawtics (סימן המילה הזהוב מהאתר הראשי) עם תוספת Studio */
export function Logo({ dark = false, size = 'md' }: { dark?: boolean; size?: 'md' | 'lg' }) {
  return (
    <span className={`logo ${dark ? 'logo-dark' : ''} logo-${size}`}>
      {/* eslint-disable-next-line @next/next/no-img-element -- ייצוא סטטי, תמונה קטנה ומקומית */}
      <img src="/brand/lawtics-wordmark.png" alt="Lawtics" className="logo-img" width={600} height={284} />
      <span className="logo-sub">Studio</span>
    </span>
  );
}
