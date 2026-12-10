import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PersonioClient } from './client';

// base-client caches the platform fetch on first use, so one stable stub is shared by all tests.
const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

const config = { clientId: 'id', clientSecret: 'secret', email: 'Jane.Doe@example.com' };

function employee(id: number, email: string) {
  return {
    type: 'Employee',
    attributes: {
      id: { value: id },
      first_name: { value: 'Jane' },
      last_name: { value: 'Doe' },
      email: { value: email }
    }
  };
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status });
}

function requestedUrls(): string[] {
  return fetchMock.mock.calls.map((call) => String(call[0]));
}

describe('PersonioClient.testConnection', () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it('reuses a valid stored token and asks for the employee by email', async () => {
    fetchMock.mockResolvedValueOnce(
      json({ success: true, data: [employee(7, 'jane.doe@example.com')] })
    );
    const client = new PersonioClient(config, {
      token: 'stored',
      expiresAt: Date.now() + 60 * 60 * 1000
    });

    const result = await client.testConnection();

    expect(result.success).toBe(true);
    expect(client.getEmployeeId()).toBe(7);
    expect(requestedUrls()).toEqual([
      'http://localhost:3002/personio/v1/company/employees?limit=1&offset=0&email=Jane.Doe%40example.com'
    ]);
  });

  it('authenticates first when there is no stored token', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ success: true, data: { token: 'fresh' } }))
      .mockResolvedValueOnce(json({ success: true, data: [employee(7, 'jane.doe@example.com')] }));

    const result = await new PersonioClient(config).testConnection();

    expect(result.success).toBe(true);
    expect(requestedUrls()[0]).toBe('http://localhost:3002/personio/v1/auth');
  });

  it('signs in again when the stored token is rejected', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ success: false, error: { message: 'Unauthorized' } }, 401))
      .mockResolvedValueOnce(json({ success: true, data: { token: 'fresh' } }))
      .mockResolvedValueOnce(json({ success: true, data: [employee(7, 'jane.doe@example.com')] }));
    const client = new PersonioClient(config, {
      token: 'revoked',
      expiresAt: Date.now() + 60 * 60 * 1000
    });

    const result = await client.testConnection();

    expect(result.success).toBe(true);
    expect(requestedUrls()[1]).toBe('http://localhost:3002/personio/v1/auth');
  });

  it('pages through the list when the email filter finds nothing', async () => {
    const firstPage = Array.from({ length: 100 }, (_, i) => employee(i + 1, `u${i}@example.com`));
    fetchMock
      .mockResolvedValueOnce(json({ success: true, data: [] }))
      .mockResolvedValueOnce(json({ success: true, data: firstPage }))
      .mockResolvedValueOnce(
        json({ success: true, data: [employee(500, 'JANE.DOE@example.com')] })
      );
    const client = new PersonioClient(config, {
      token: 'stored',
      expiresAt: Date.now() + 60 * 60 * 1000
    });

    const result = await client.testConnection();

    expect(result.success).toBe(true);
    expect(client.getEmployeeId()).toBe(500);
    expect(requestedUrls()[2]).toContain('limit=100&offset=100');
  });
});
