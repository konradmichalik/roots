import { describe, expect, it } from 'vitest';
import { parseTokenErrorBody } from './oauth-manager';

describe('parseTokenErrorBody', () => {
  it('requires a new sign-in for a rejected refresh token', () => {
    const error = parseTokenErrorBody(
      JSON.stringify({ error: 'invalid_grant', error_description: 'AADSTS70008: expired' })
    );

    expect(error.oauthError).toBe('invalid_grant');
    expect(error.message).toBe('AADSTS70008: expired');
    expect(error.requiresReauth).toBe(true);
  });

  it('treats other OAuth errors as transient', () => {
    const error = parseTokenErrorBody(JSON.stringify({ error: 'temporarily_unavailable' }));

    expect(error.requiresReauth).toBe(false);
  });

  it('treats transport errors and non-JSON bodies as transient', () => {
    expect(parseTokenErrorBody('error sending request for url').requiresReauth).toBe(false);
    expect(parseTokenErrorBody('<html>502 Bad Gateway</html>').requiresReauth).toBe(false);
    expect(parseTokenErrorBody('').message).toBe('Token request failed');
  });
});
