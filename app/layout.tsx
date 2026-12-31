import type { Metadata, Viewport } from "next";
import localFont from "next/font/local";
import { cookies } from "next/headers";
import { SESSION_COOKIE_NAME, verifySessionToken } from "@/lib/auth/session";
import { DEFAULT_DARK_THEME_ID, DEFAULT_THEME_ID, getTheme, isThemeId } from "@/lib/theme-catalog";
import { LEGACY_STORAGE_KEYS, STORAGE_KEYS } from "@/lib/storage-keys";
import { themeBootstrapScript } from "@/lib/theme-bootstrap";
import { chatFontSizeBootstrapScript } from "@/lib/chat-font-size-bootstrap";
import "@fontsource-variable/noto-serif-sc/wght.css";
import "./fonts.css";
import "./globals.css";

// The fonts are files from the @fontsource-variable packages, so a build needs no
// request to Google. These three faces are preloaded; app/fonts.css and the
// Noto Serif SC import cover every other slice, fetched only when used. Each face
// keeps its unicode-range and has no generated Arial fallback, which would sit
// before those slices in the stack and swallow their glyphs.
const notoSansMono = localFont({
  src: "../node_modules/@fontsource-variable/noto-sans-mono/files/noto-sans-mono-latin-wght-normal.woff2",
  weight: "100 900",
  variable: "--font-noto-mono",
  display: "swap",
  adjustFontFallback: false,
  declarations: [{ prop: "unicode-range", value: "U+0, U+D, U+20-7E, U+A0-AC, U+AE-FF, U+131, U+152-153, U+1D5-1D8, U+1DB-1DC, U+1DE-1DF, U+1FA-1FB, U+22A-22D, U+2BB-2BC, U+2C6, U+2DA, U+2DC, U+300-304, U+308-30A, U+323, U+327, U+329, U+1E08-1E09, U+1E2E-1E2F, U+1E4C-1E4F, U+1EA0-1EA1, U+1EA4-1EAD, U+1EB8-1EB9, U+1EBE-1EC7, U+1ECC-1ECD, U+1ED0-1ED9, U+2002, U+2009, U+200B, U+2013-2014, U+2018-201A, U+201C-201E, U+2022, U+2026, U+202F, U+2032-2033, U+2039-203A, U+2044, U+2066-2069, U+20AC, U+2122, U+2191, U+2193, U+2212, U+FEFF, U+FFFD" }],
});
const notoSansMonoCyrillic = localFont({
  src: "../node_modules/@fontsource-variable/noto-sans-mono/files/noto-sans-mono-cyrillic-wght-normal.woff2",
  weight: "100 900",
  variable: "--font-noto-mono-cyrillic",
  display: "swap",
  adjustFontFallback: false,
  declarations: [{ prop: "unicode-range", value: "U+0, U+D, U+20, U+A0, U+301, U+400-45F, U+490-491, U+4B0-4B1, U+2116" }],
});
// Display serif pair for the warm-humanistic heading voice: Source Serif 4
// covers latin, Noto Serif SC covers CJK (both consumed by --font-serif).
const sourceSerif = localFont({
  src: "../node_modules/@fontsource-variable/source-serif-4/files/source-serif-4-latin-wght-normal.woff2",
  weight: "200 900",
  variable: "--font-source-serif",
  display: "swap",
  adjustFontFallback: false,
  declarations: [{ prop: "unicode-range", value: "U+20-7E, U+A0-FF, U+131, U+152-153, U+1D5-1D8, U+1DB-1DC, U+2BB-2BC, U+2C6, U+2DA, U+2DC, U+300-304, U+308-309, U+323, U+329, U+1EA0-1EA1, U+1EA4-1EAD, U+1EB8-1EB9, U+1EBE-1EC7, U+1ECC-1ECD, U+1ED0-1ED9, U+2002, U+2009, U+200B, U+2013-2014, U+2018-201A, U+201C-201E, U+2022, U+2026, U+202F, U+2032-2033, U+2039-203A, U+2044, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215" }],
});
const legacyStorageKeys = JSON.stringify(LEGACY_STORAGE_KEYS);

/**
 * The signed-in account's saved theme, or null when signed out or never
 * chosen. Read here, on the server, so the FIRST paint on any device is the
 * user's own choice: theme selection used to live only in one browser's
 * localStorage, so a theme picked on the desktop never reached the phone, and
 * the phone (and the home-screen app, which has storage of its own) stayed on
 * the default. A bad cookie or an unreadable account store simply means "no
 * preference" — the bootstrap below falls back to the browser's choice.
 */
async function accountTheme(): Promise<string | null> {
  try {
    const store = await cookies();
    const user = verifySessionToken(store.get(SESSION_COOKIE_NAME)?.value);
    const theme = user?.preferences?.theme ?? null;
    return isThemeId(theme) ? theme : null;
  } catch {
    return null;
  }
}

export const metadata: Metadata = {
  title: "Cody",
  description: "A self-hosted web workspace for coding agents.",
  manifest: "/manifest.webmanifest",
  // PWA-like behavior on iOS: standalone chrome, no telephone autodetect.
  // "black-translucent" is what makes an installed Cody use the WHOLE screen:
  // the web view extends under the status bar instead of being letterboxed by
  // an opaque strip the app cannot colour. Every viewport-anchored top edge
  // pays for it by padding `var(--safe-top)` (app/globals.css) — the top bar
  // then paints --bg-panel behind the clock and puts its controls below it.
  appleWebApp: {
    capable: true,
    title: "Cody",
    statusBarStyle: "black-translucent",
  },
  formatDetection: {
    telephone: false,
  },
};

// theme-color adapts to light/dark so the browser chrome / iOS status bar
// matches the active theme. It is the theme's --bg-panel, not its --bg: the
// chrome sits against the TOP BAR, and a --bg-coloured status bar read as a
// band above it. `viewportFit: cover` exposes the real insets to the
// `--safe-*` variables every edge pads with.
export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  // Light/dark pair so first paint matches before the theme bootstrap script
  // rewrites the meta tag; an installed window reads the manifest instead.
  themeColor: [
    { media: "(prefers-color-scheme: dark)", color: getTheme(DEFAULT_DARK_THEME_ID).preview.surface },
    { media: "(prefers-color-scheme: light)", color: getTheme(DEFAULT_THEME_ID).preview.surface },
  ],
};

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const savedTheme = await accountTheme();
  // Rendered straight onto <html> so the server's HTML already carries the
  // right palette; the bootstrap script then only confirms it.
  const savedMode = savedTheme ? getTheme(savedTheme).mode : null;
  return (
    <html
      lang="en"
      translate="no"
      data-theme={savedTheme ?? undefined}
      className={`${notoSansMono.variable} ${notoSansMonoCyrillic.variable} ${sourceSerif.variable} notranslate${savedMode === "dark" ? " dark" : ""}`}
      suppressHydrationWarning
    >
      <head>
        <meta name="google" content="notranslate" />
        {/* Move any pre-fork ompweb keys into the `cody:` namespace FIRST, so the
            theme and language bootstraps below (and every component after them)
            only ever read the current keys. Mirrors migrateLegacyStorage(). */}
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){try{var m=${legacyStorageKeys};for(var i=0;i<m.length;i++){try{var o=m[i][0],n=m[i][1];if(localStorage.getItem(n)!==null){localStorage.removeItem(o);continue}var v=localStorage.getItem(o);if(v===null)continue;localStorage.setItem(n,v);localStorage.removeItem(o)}catch(e){}}}catch(e){}})();`,
          }}
        />
        <script dangerouslySetInnerHTML={{ __html: themeBootstrapScript(savedTheme) }} />
        <script dangerouslySetInnerHTML={{ __html: chatFontSizeBootstrapScript() }} />
        {/* Apply the theme before first paint so neither the UI nor the browser
            chrome flashes the wrong palette: the account's saved theme, then
            this browser's, then the device's colour scheme (lib/theme-bootstrap.ts). */}
        <script
          dangerouslySetInnerHTML={{
            __html: `(function(){try{var l=localStorage.getItem(${JSON.stringify(STORAGE_KEYS.lang)});if(l!=="en"&&l!=="zh-CN"&&l!=="ja"){var n=(navigator.language||"").toLowerCase();l=n.indexOf("zh")===0?"zh-CN":n.indexOf("ja")===0?"ja":"en"}document.documentElement.lang=l}catch(e){}})();`,
          }}
        />
      </head>
      {/* --app-height is set only while a phone's soft keyboard is up
          (hooks/useVisualViewportHeight.ts); otherwise the dynamic viewport
          unit already tracks the browser chrome. */}
      <body translate="no" className="notranslate" style={{ height: "var(--app-height, 100dvh)", display: "flex", flexDirection: "column" }}>
        {children}
        {/* Register the no-op service worker after load: Chromium's PWA
            install prompt requires one; it caches nothing (see public/sw.js).
            A page framed by another app (/embed/*) is not one to install. */}
        <script
          dangerouslySetInnerHTML={{
            __html: `if("serviceWorker" in navigator&&!location.pathname.startsWith("/embed/")){window.addEventListener("load",function(){navigator.serviceWorker.register("/sw.js").catch(function(){})})}`,
          }}
        />
      </body>
    </html>
  );
}
