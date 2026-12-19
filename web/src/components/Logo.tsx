export function Logo({ dark = false }: { dark?: boolean }) {
  return (
    <span className={`logo ${dark ? 'logo-dark' : ''}`}>
      <span className="logo-main">Lawtics</span>
      <span className="logo-sub">Studio</span>
    </span>
  );
}
