import '@testing-library/jest-dom/vitest';
import { cleanup, configure } from '@testing-library/react';
import { afterEach } from 'vitest';

// Routes are lazy-loaded: the first findBy* in a file waits for a cold dynamic import, which can
// exceed Testing Library's 1s default when many workers start at once. Only the wait ceiling
// changes; every assertion is unchanged and passing queries still resolve immediately.
configure({ asyncUtilTimeout: 5000 });

afterEach(() => {
  cleanup();
  try { window.localStorage.clear(); } catch { /* ignore */ }
});
