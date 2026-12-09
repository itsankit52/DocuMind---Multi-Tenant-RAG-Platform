import { beforeEach, describe, expect, it, vi } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { authApi, organizationApi } from './apiMock';
import { mockSignedIn, ORG_A, renderApp, resetApiMocks } from './utils';

vi.mock('../api/endpoints', () => import('./apiMock'));

// Phase 5.5: admin usage analytics page.
const analytics = (days, questions) => ({
  periodDays: days,
  documents: { total: 3, byStatus: { ready: 2, failed: 1 }, storageBytes: 2048 },
  processing: { succeeded: 2, failed: 1, medianSeconds: 12.5 },
  chat: { questions, answers: questions, activeUsers: 2, conversations: 4, failedAnswers: 1 },
  questionsByDay: [{ day: '2026-12-09', questions }, { day: '2026-12-10', questions: 0 }],
});

describe('UsagePage', () => {
  beforeEach(() => resetApiMocks());

  it('shows organization counts and switches the period', async () => {
    mockSignedIn({ role: 'admin' });
    organizationApi.analytics.mockImplementation((_, { days }) => Promise.resolve(analytics(days, days === 7 ? 2 : 5)));
    renderApp('/settings/usage');
    const summary = within(await screen.findByRole('region', { name: 'Usage summary' }));
    expect(summary.getByText('5')).toBeInTheDocument();
    expect(summary.getByText('2 active people')).toBeInTheDocument();
    expect(summary.getByText('2 ok · 1 failed')).toBeInTheDocument();
    expect(summary.getByText('Median 12.5 s')).toBeInTheDocument();
    const table = within(screen.getByRole('table', { name: 'Questions per day' }));
    expect(table.getByText('2026-12-09')).toBeInTheDocument();
    expect(table.queryByText('2026-12-10')).not.toBeInTheDocument();
    expect(organizationApi.analytics).toHaveBeenCalledWith(ORG_A.organization_id, { days: 30 });

    await userEvent.setup().selectOptions(screen.getByLabelText('Period'), '7');
    await waitFor(() => expect(organizationApi.analytics).toHaveBeenLastCalledWith(ORG_A.organization_id, { days: 7 }));
    expect(await screen.findByText('2 ok · 1 failed')).toBeInTheDocument();
  });

  it('is not available to members', async () => {
    mockSignedIn({ role: 'member' });
    renderApp('/settings/usage');
    await waitFor(() => expect(authApi.me).toHaveBeenCalled());
    expect(screen.queryByRole('region', { name: 'Usage summary' })).not.toBeInTheDocument();
    expect(organizationApi.analytics).not.toHaveBeenCalled();
  });
});
