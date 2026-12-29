import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Modal } from '../components/Modal';

vi.mock('../api/endpoints', () => import('./apiMock'));

describe('Modal focus trap (audit FE-14)', () => {
  it('Shift+Tab from the dialog container (no body control) stays inside the dialog', async () => {
    render(<><button type="button">Behind</button><Modal title="Info" onClose={vi.fn()}><p>Text only</p></Modal></>);
    const dialog = screen.getByRole('dialog', { name: 'Info' });
    expect(dialog).toHaveFocus(); // no control in the body: the container itself is focused
    await userEvent.setup().keyboard('{Shift>}{Tab}{/Shift}');
    expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Behind' })).not.toHaveFocus();
  });
});

describe('Page structure (audit FE-14)', () => {
  it('auth pages have a level-1 heading', async () => {
    const { AuthCard } = await import('../pages/AuthPages');
    const { MemoryRouter } = await import('react-router-dom');
    render(<MemoryRouter><AuthCard title="Sign in to continue"><p>form</p></AuthCard></MemoryRouter>);
    expect(screen.getByRole('heading', { level: 1, name: 'Sign in to continue' })).toBeInTheDocument();
  });
});

describe('App layout (audit FE-14)', () => {
  const setup = async ({ narrow }) => {
    const { mockSignedIn, renderApp, resetApiMocks } = await import('./utils');
    resetApiMocks();
    mockSignedIn();
    vi.stubGlobal('matchMedia', (q) => ({ matches: narrow && q === '(max-width: 768px)', media: q, addEventListener() {}, removeEventListener() {} }));
    renderApp('/');
    await screen.findByRole('heading', { level: 1, name: 'Dashboard' });
  };
  afterEach(() => vi.unstubAllGlobals());

  it('on a narrow screen the closed sidebar is inert; opening the menu makes it usable', async () => {
    await setup({ narrow: true });
    const sidebar = document.getElementById('sidebar');
    expect(sidebar).toHaveAttribute('inert'); // jsdom has no .inert property
    await userEvent.setup().click(screen.getByRole('button', { name: 'Open navigation' }));
    expect(sidebar).not.toHaveAttribute('inert');
  });

  it('on a wide screen the sidebar is never inert', async () => {
    await setup({ narrow: false });
    expect(document.getElementById('sidebar')).not.toHaveAttribute('inert');
  });

  it('sets a page title per route and moves focus to the new page after navigating', async () => {
    await setup({ narrow: false });
    await waitFor(() => expect(document.title).toBe('Dashboard · DocuMind')); // set in an effect, after the render
    const user = userEvent.setup();
    const link = within(screen.getByRole('navigation', { name: 'Main' })).getByRole('link', { name: 'Settings' });
    await user.click(link);
    await screen.findByRole('heading', { level: 1, name: 'Settings' });
    await waitFor(() => expect(document.title).toBe('Settings · DocuMind'));
    await waitFor(() => expect(screen.getByRole('main')).toHaveFocus());
  });
});
