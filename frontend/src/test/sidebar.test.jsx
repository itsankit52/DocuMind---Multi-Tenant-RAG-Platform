/** Responsive sidebar: a drawer on phones; beside the page and collapsible on tablets and desktops. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { conversationApi } from './apiMock';
import { mockSignedIn, renderApp, resetApiMocks } from './utils';

vi.mock('../api/endpoints', () => import('./apiMock'));

let width;
const listeners = new Set();
const resize = (w) => act(async () => { width = w; listeners.forEach(fn => fn()); });
const shell = () => document.querySelector('.app-shell');
const sidebar = () => document.getElementById('sidebar');
const button = (name) => screen.getByRole('button', { name });
const link = (name) => within(screen.getByRole('navigation', { name: 'Main' })).getByRole('link', { name });

async function open(w, route = '/') {
  width = w;
  renderApp(route);
  await screen.findByRole('heading', { level: 1, name: 'Dashboard' });
  return userEvent.setup();
}

beforeEach(() => {
  resetApiMocks();
  mockSignedIn();
  listeners.clear();
  vi.stubGlobal('matchMedia', (q) => ({
    get matches() { return width <= parseFloat(q.match(/max-width: ([\d.]+)px/)?.[1] ?? 0); },
    addEventListener: (_t, fn) => listeners.add(fn),
    removeEventListener: (_t, fn) => listeners.delete(fn),
  }));
});
afterEach(() => vi.unstubAllGlobals());

const expectClosed = () => {
  expect(shell()).not.toHaveClass('menu-open');
  expect(sidebar()).toHaveAttribute('inert');
  expect(document.querySelector('.backdrop')).toBeNull();
  expect(document.querySelector('.app-main')).not.toHaveAttribute('inert');
  expect(document.body.style.overflow).toBe('');
};

describe('phone drawer', () => {
  it('is closed at first; opening it shows the overlay, locks the page and focuses the close button', async () => {
    const user = await open(375);
    expectClosed();
    const toggle = button('Open navigation');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).toHaveAttribute('aria-controls', 'sidebar');
    await user.click(toggle);
    expect(shell()).toHaveClass('menu-open');
    expect(sidebar()).not.toHaveAttribute('inert');
    expect(document.querySelector('.backdrop')).toBeInTheDocument();
    expect(document.querySelector('.app-main')).toHaveAttribute('inert');
    expect(document.body.style.overflow).toBe('hidden');
    expect(button('Close navigation')).toHaveFocus();
  });

  it.each([
    ['the close button', user => user.click(button('Close navigation'))],
    ['the overlay', user => user.click(document.querySelector('.backdrop'))],
    ['Escape', user => user.keyboard('{Escape}')],
    ['the link of the current page', user => user.click(link('Dashboard'))],
  ])('%s closes it and returns focus to the menu button', async (_name, close) => {
    const user = await open(375);
    await user.click(button('Open navigation'));
    await close(user);
    expectClosed();
    expect(button('Open navigation')).toHaveFocus();
  });

  it('choosing another page closes it and moves focus to that page', async () => {
    const user = await open(375);
    await user.click(button('Open navigation'));
    await user.click(link('Settings'));
    await screen.findByRole('heading', { level: 1, name: 'Settings' });
    expectClosed();
    await waitFor(() => expect(screen.getByRole('main')).toHaveFocus());
  });

  it('is reset by growing to a desktop: nothing stays locked, and it is closed when shrinking back', async () => {
    const user = await open(375);
    await user.click(button('Open navigation'));
    await resize(1440);
    expect(shell()).not.toHaveClass('menu-open');
    expect(shell()).not.toHaveClass('nav-collapsed');
    expect(sidebar()).not.toHaveAttribute('inert');
    expect(document.querySelector('.app-main')).not.toHaveAttribute('inert');
    expect(document.body.style.overflow).toBe('');
    await resize(375);
    expectClosed();
  });
});

describe('"All chats" button', () => {
  const page = () => document.querySelector('.chat-page');
  const openChat = async (w) => {
    width = w;
    const conv = (id, title) => ({ id, title, updated_at: '2026-12-20T10:00:00Z' });
    conversationApi.list.mockResolvedValue({ conversations: [conv('c1', 'First'), conv('c2', 'Second')] });
    conversationApi.get.mockImplementation(id => Promise.resolve({ conversation: conv(id, id === 'c1' ? 'First' : 'Second'), messages: [] }));
    renderApp('/chat/c1');
    await screen.findByRole('heading', { level: 1, name: 'First' });
    return userEvent.setup();
  };

  it('on a desktop the list is shown as before, and the button hides and shows it', async () => {
    const user = await openChat(1440);
    const toggle = button('All chats');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(document.getElementById(toggle.getAttribute('aria-controls'))).toHaveClass('conv-sidebar');
    await user.click(toggle);
    expect(page()).toHaveClass('chats-hidden');
    await user.click(toggle);
    expect(page()).not.toHaveClass('chats-hidden');
    await user.click(await screen.findByRole('link', { name: /Second/ }));
    await screen.findByRole('heading', { level: 1, name: 'Second' });
    expect(page()).not.toHaveClass('chats-hidden');
  });

  it('on a phone the button opens the list, and choosing a chat closes it', async () => {
    const user = await openChat(375);
    expect(page()).toHaveClass('chats-hidden');
    await user.click(button('All chats'));
    expect(button('All chats')).toHaveAttribute('aria-expanded', 'true');
    expect(page()).not.toHaveClass('chats-hidden');
    await user.click(await screen.findByRole('link', { name: /Second/ }));
    await screen.findByRole('heading', { level: 1, name: 'Second' });
    expect(page()).toHaveClass('chats-hidden');
  });
});

describe('tablet and desktop', () => {
  it.each([[768, true], [1023, true], [1024, false], [1440, false]])('at %ipx it starts collapsed: %s', async (w, collapsed) => {
    await open(w);
    expect(shell().classList.contains('nav-collapsed')).toBe(collapsed);
    expect(button(collapsed ? 'Open navigation' : 'Collapse navigation')).toHaveAttribute('aria-expanded', String(!collapsed));
    expect(sidebar()).not.toHaveAttribute('inert');
  });

  it('toggles beside the page (no overlay), stays as chosen across pages and is remembered', async () => {
    const user = await open(1440);
    await user.click(button('Collapse navigation'));
    expect(shell()).toHaveClass('nav-collapsed');
    expect(document.querySelector('.backdrop')).toBeNull();
    expect(window.localStorage.getItem('documind.sidebarCollapsed')).toBe('true');
    await user.click(button('Open navigation'));
    expect(shell()).not.toHaveClass('nav-collapsed');
    await user.click(link('Settings'));
    await screen.findByRole('heading', { level: 1, name: 'Settings' });
    expect(shell()).not.toHaveClass('nav-collapsed');
  });

  it('starts as it was left, but a phone always starts with the drawer closed', async () => {
    window.localStorage.setItem('documind.sidebarCollapsed', 'true');
    await open(1440);
    expect(shell()).toHaveClass('nav-collapsed');
    await resize(375);
    expect(shell()).not.toHaveClass('nav-collapsed');
    expectClosed();
  });
});
