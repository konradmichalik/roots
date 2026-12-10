import { describe, expect, it, vi } from 'vitest';
import { JiraCloudWorklogClient } from './cloud-client';

describe('JiraWorklogClient search', () => {
  it('restricts the worklog search to the current user', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ issues: [], isLast: true })));
    vi.stubGlobal('fetch', fetchMock);

    const client = new JiraCloudWorklogClient({
      baseUrl: 'https://acme.atlassian.net',
      instanceType: 'cloud',
      email: 'me@example.com',
      apiToken: 'token'
    });
    await client.getWorklogsForRange('2026-01-01', '2026-01-31');

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.jql).toBe(
      'worklogAuthor = currentUser() AND worklogDate >= "2026-01-01" AND worklogDate <= "2026-01-31"'
    );
  });
});
