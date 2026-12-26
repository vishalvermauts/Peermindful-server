/*
 * Content security policies for the two browser surfaces. Everything is same-origin except what Firebase web sign-in
 * with Google needs (https://firebase.google.com/docs/auth/web/redirect-best-practices and the popup flow):
 *  - script https://apis.google.com: the loader for Firebase's sign-in helper frame (popup and redirect);
 *  - frame  https://<authDomain> (*.firebaseapp.com): that helper frame; accounts.google.com: Google's own frames;
 *  - connect identitytoolkit / securetoken.googleapis.com: sign-in and ID token refresh.
 * The sign-in popup is a separate window, which a policy does not restrict, but `Cross-Origin-Opener-Policy` must stay
 * `same-origin-allow-popups` or the popup cannot report back.
 */
const FIREBASE_CONNECT = "https://identitytoolkit.googleapis.com https://securetoken.googleapis.com";

const frames = (authDomain: string | undefined, extra: string) => [authDomain ? `https://${authDomain}` : "", extra].filter(Boolean).join(" ") || "'none'";

/** The Expo web app. Inline styles are needed: react-native-web writes its styles into the page as it runs. No inline script. */
export const webAppCsp = (authDomain: string | undefined): string => [
  "default-src 'self'",
  "script-src 'self' https://apis.google.com",
  "style-src 'self' 'unsafe-inline'",
  // Google profile pictures, and images the app builds in memory.
  "img-src 'self' data: blob: https://*.googleusercontent.com",
  "font-src 'self' data:",
  `connect-src 'self' ${FIREBASE_CONNECT}`,
  `frame-src ${frames(authDomain, "https://accounts.google.com")}`,
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

/** The admin page: nothing inline, nothing from elsewhere beyond sign-in. */
export const adminCsp = (authDomain: string | undefined): string => [
  "default-src 'none'",
  "script-src 'self' https://apis.google.com",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  `connect-src 'self' ${FIREBASE_CONNECT}`,
  `frame-src ${frames(authDomain, "")}`,
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

export const browserHeaders = (csp: string): Record<string, string> => ({
  "content-security-policy": csp,
  "cross-origin-opener-policy": "same-origin-allow-popups",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
});
