import type { NextConfig } from 'next';

// אתר סטטי שמוגש מ-Firebase Hosting. כל הנתונים נטענים בדפדפן דרך Firebase SDK,
// וההרשאות נאכפות בכללי האבטחה ובפונקציות.
const config: NextConfig = {
  output: 'export',
  trailingSlash: false,
  images: { unoptimized: true },
  reactStrictMode: true,
  poweredByHeader: false,
};

export default config;
