import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { LazyLoadBoundary } from '../components/Feedback';

function BrokenChunk() {
  throw new Error('Failed to fetch dynamically imported module: https://app.example/assets/x.js');
}

describe('LazyLoadBoundary', () => {
  it('shows a fixed reload message when a lazy chunk fails, without the error details', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {}); // React reports caught errors
    const { container } = render(<LazyLoadBoundary><BrokenChunk /></LazyLoadBoundary>);
    expect(screen.getByRole('heading', { name: "This page couldn't be loaded" })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/Failed to fetch|https?:/);
    vi.restoreAllMocks();
  });

  it('renders children normally', () => {
    render(<LazyLoadBoundary><p>Page content</p></LazyLoadBoundary>);
    expect(screen.getByText('Page content')).toBeInTheDocument();
  });
});

describe('LazyLoadBoundary: other errors (audit FE-15)', () => {
  function BrokenRender() {
    throw new TypeError("Cannot read properties of undefined (reading 'map')");
  }

  it('a render error is not reported as a connection problem, and shows no details', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { container } = render(<LazyLoadBoundary><BrokenRender /></LazyLoadBoundary>);
    expect(screen.getByRole('heading', { name: 'Something went wrong on this page' })).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/connection|Cannot read|map/);
    expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument();
    vi.restoreAllMocks();
  });

  it.each([
    ['Failed to fetch dynamically imported module: https://x/a.js'],
    ['Importing a module script failed.'],
    ['error loading dynamically imported module'],
    ['Unable to preload CSS for /assets/a.css'],
  ])('recognises chunk failures: %s', async (message) => {
    const { isChunkLoadError } = await import('../components/Feedback');
    expect(isChunkLoadError(new Error(message))).toBe(true);
    expect(isChunkLoadError(new TypeError('x is not a function'))).toBe(false);
  });
});
