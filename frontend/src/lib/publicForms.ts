/** The registration forms people fill in themselves live on the public website, not in this app. */
const PUBLIC_SITE = (process.env.NEXT_PUBLIC_PUBLIC_SITE_URL || "https://www.rccgros.org").replace(/\/$/, "");

export const PUBLIC_FORMS = {
  member: `${PUBLIC_SITE}/member`,
  eMember: `${PUBLIC_SITE}/e-member`,
  firstTimer: `${PUBLIC_SITE}/first-timer`,
  secondTimer: `${PUBLIC_SITE}/second-timer`,
  newConvert: `${PUBLIC_SITE}/new-believer`,
} as const;
