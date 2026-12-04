import { createRoot } from 'react-dom/client';

import App from './App';
import { BUILD_LABEL, BUILD_DATE_LABEL } from './lib/build-info';

import './index.css';

// ── Scroll restoration ────────────────────────────────────────────────────────
// Disable the browser's automatic scroll restoration so we can handle it
// ourselves in App.tsx. Without this, the browser tries to scroll to the
// previous page's position the moment the URL changes — which races with
// framer-motion's exit animation and produces a visible "scroll jump"
// glitch on the new page (especially noticeable when navigating away from
// a long search-results list).
if ('scrollRestoration' in history) {
  history.scrollRestoration = 'manual';
}

// ── Build banner ──────────────────────────────────────────────────────────
// Ends the "which build am I actually looking at?" ambiguity for good:
// console banner + <html data-build> here, Settings page footer in-app.
// Compare the id against the repo's latest commit on GitHub to confirm a
// deploy/browser cache is fresh.
try {
  document.documentElement.dataset.build = BUILD_LABEL;
  console.info(
    `%cAniStream%c build ${BUILD_LABEL}${BUILD_DATE_LABEL ? ` · ${BUILD_DATE_LABEL}` : ''}`,
    'background:#e11d48;color:#fff;padding:2px 6px;border-radius:4px;font-weight:700',
    'color:#e11d48;font-weight:700',
  );
} catch { /* never block boot */ }

createRoot(document.getElementById('root')!).render(<App />);
