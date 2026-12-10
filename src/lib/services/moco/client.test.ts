import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MocoClient } from './client';

function activity(id: number) {
  return { id, date: '2026-01-15', hours: 1 };
}

function page(items: unknown[], headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(items), { status: 200, headers });
}

function createClient(): MocoClient {
  return new MocoClient({
    baseUrl: 'https://acme.mocoapp.com/api/v1',
    apiKey: 'key',
    domain: 'acme'
  });
}

// base-client caches the platform fetch on first use, so one stable stub is shared by all tests.
const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

describe('MocoClient pagination', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it('follows X-Total / X-Per-Page and returns all pages', async () => {
    const pageHeaders = { 'X-Total': '150', 'X-Per-Page': '100' };
    const first = Array.from({ length: 100 }, (_, i) => activity(i + 1));
    const second = Array.from({ length: 50 }, (_, i) => activity(i + 101));
    fetchMock
      .mockResolvedValueOnce(page(first, pageHeaders))
      .mockResolvedValueOnce(page(second, pageHeaders));

    const activities = await createClient().getActivities('2026-01-01', '2026-01-31');

    expect(activities).toHaveLength(150);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe(
      'https://acme.mocoapp.com/api/v1/activities?from=2026-01-01&to=2026-01-31&page=2'
    );
  });

  it('issues a single request when everything fits on one page', async () => {
    fetchMock.mockResolvedValueOnce(page([activity(1)], { 'X-Total': '1', 'X-Per-Page': '100' }));

    const activities = await createClient().getActivities('2026-01-01', '2026-01-31');

    expect(activities).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('falls back to the first page when pagination headers are missing', async () => {
    fetchMock.mockResolvedValueOnce(page([activity(1), activity(2)]));

    const activities = await createClient().getActivities('2026-01-01', '2026-01-31');

    expect(activities).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
