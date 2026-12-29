import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MessageContent } from '../components/MessageContent';
import { authApi, conversationApi } from './apiMock';
import { mockSignedIn, renderApp, resetApiMocks, unauthorized } from './utils';

vi.mock('../api/endpoints', () => import('./apiMock'));

beforeEach(() => { resetApiMocks(); });

describe('Markdown in answers', () => {
  it('shows a Markdown table as a table that can be scrolled with the keyboard', () => {
    render(<MessageContent text={'| Type | Days |\n|---|---|\n| Annual | 24 |'} />);
    expect(screen.getByRole('group', { name: 'Table' })).toHaveAttribute('tabindex', '0');
    expect(screen.getByRole('columnheader', { name: 'Days' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: '24' })).toBeInTheDocument();
  });

  it('copes with a table that is still being streamed, and does not link bare addresses', () => {
    const { rerender } = render(<MessageContent text={'| Type | Days |\n|--'} />);
    rerender(<MessageContent text={'| Type | Days |\n|---|---|\n| Annual'} />);
    expect(screen.getByRole('cell', { name: 'Annual' })).toBeInTheDocument();
    rerender(<MessageContent text="See https://example.com now" />);
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('still drops raw HTML and unsafe links inside a table', () => {
    const { container } = render(<MessageContent text={'| A |\n|---|\n| <img src=x onerror=alert(1)> [x](javascript:alert(1)) |'} />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('a')?.getAttribute('href') || '').not.toContain('javascript');
  });
});

describe('Password fields', () => {
  it('can be shown and hidden, and stay hidden by default', async () => {
    authApi.me.mockRejectedValue(unauthorized());
    renderApp('/login');
    const user = userEvent.setup();
    const field = await screen.findByLabelText('Password');
    await user.type(field, 'secret');
    expect(field).toHaveAttribute('type', 'password');
    await user.click(screen.getByRole('button', { name: 'Show password' }));
    expect(field).toHaveAttribute('type', 'text');
    expect(field).toHaveValue('secret');
    expect(authApi.login).not.toHaveBeenCalled(); // the button does not submit the form
    await user.click(screen.getByRole('button', { name: 'Hide password' }));
    expect(field).toHaveAttribute('type', 'password');
  });
});

describe('Confirmation dialog', () => {
  it('starts on Cancel, and Escape cancels and returns focus to the button', async () => {
    mockSignedIn({ role: 'member' });
    conversationApi.list.mockResolvedValue({ conversations: [{ id: 'c1', title: 'Leave', updated_at: '2026-12-20T10:00:00Z' }] });
    renderApp('/chat');
    const user = userEvent.setup();
    const remove = await screen.findByRole('button', { name: 'Delete Leave' });
    await user.click(remove);
    const dialog = screen.getByRole('dialog', { name: 'Delete conversation?' });
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(remove).toHaveFocus();
    expect(conversationApi.remove).not.toHaveBeenCalled();
  });
});
