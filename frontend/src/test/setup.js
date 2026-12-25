import '@testing-library/jest-dom/vitest';
import { cleanup, configure } from '@testing-library/react';
import { afterEach, beforeAll } from 'vitest';
import { clearListCache } from '../utils/listCache';

// Routes are lazy-loaded: the first findBy* in a file waits for a cold dynamic import, which can
// exceed Testing Library's 1s default when many workers start at once. Only the wait ceiling
// changes; every assertion is unchanged and passing queries still resolve immediately.
configure({ asyncUtilTimeout: 5000 });

// Load every page module once before a file's tests run, so a cold dynamic import (transform +
// evaluation, slow when all workers start at once) is not counted against a query's wait limit.
// Runs after the test file's vi.mock() calls are registered, so pages see the mocked modules.
// The glob follows src/pages, so new lazy pages are covered without editing this list.
const pageModules = import.meta.glob('../pages/*.jsx');
beforeAll(() => Promise.all(Object.values(pageModules).map(load => load())), 60000);

afterEach(() => {
  cleanup();
  clearListCache();
  try { window.localStorage.clear(); } catch { /* ignore */ }
});
