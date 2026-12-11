// Describes which parts of a stored value are credentials, so they can live in the macOS
// Keychain while the rest stays in settings.json. Keys are the plain storage key names,
// credentials.test.ts checks they exist in STORAGE_KEYS.
type SecretSpec =
  | { kind: 'whole' }
  | { kind: 'fields'; fields: readonly string[] }
  | { kind: 'listField'; idField: string; field: string };

const SECRET_SPECS: Record<string, SecretSpec> = {
  'moco-config': { kind: 'fields', fields: ['apiKey'] },
  'personio-config': { kind: 'fields', fields: ['clientSecret'] },
  'personio-token': { kind: 'whole' },
  'outlook-tokens': { kind: 'whole' },
  'jira-configs': { kind: 'listField', idField: 'id', field: 'credentials' }
};

type PlainObject = Record<string, unknown>;

export interface SplitSecrets {
  publicValue: unknown;
  secrets: Record<string, unknown>;
}

export function getSecretSpec(key: string): SecretSpec | undefined {
  return SECRET_SPECS[key];
}

function omit(source: PlainObject, fields: readonly string[]): PlainObject {
  return Object.fromEntries(Object.entries(source).filter(([name]) => !fields.includes(name)));
}

function pick(source: PlainObject, fields: readonly string[]): PlainObject {
  return Object.fromEntries(Object.entries(source).filter(([name]) => fields.includes(name)));
}

function listAccount(key: string, id: unknown): string {
  return `${key}:${String(id)}`;
}

export function splitSecrets(key: string, value: unknown): SplitSecrets {
  const spec = SECRET_SPECS[key];
  if (!spec) return { publicValue: value, secrets: {} };

  switch (spec.kind) {
    case 'whole':
      return { publicValue: undefined, secrets: { [key]: value } };
    case 'fields': {
      const secret = pick(value as PlainObject, spec.fields);
      return {
        publicValue: omit(value as PlainObject, spec.fields),
        secrets: Object.keys(secret).length > 0 ? { [key]: secret } : {}
      };
    }
    case 'listField': {
      const items = value as PlainObject[];
      return {
        publicValue: items.map((item) => omit(item, [spec.field])),
        secrets: Object.fromEntries(
          items
            .filter((item) => spec.field in item)
            .map((item) => [listAccount(key, item[spec.idField]), item[spec.field]])
        )
      };
    }
  }
}

/** Puts the secrets back. Returns null when a secret is missing, so a half-restored config never leaks out. */
export function mergeSecrets(
  key: string,
  publicValue: unknown,
  secrets: Record<string, unknown>
): unknown {
  const spec = SECRET_SPECS[key];
  if (!spec) return publicValue ?? null;

  switch (spec.kind) {
    case 'whole':
      return secrets[key] ?? null;
    case 'fields':
      return secrets[key] === undefined || !publicValue
        ? null
        : { ...(publicValue as PlainObject), ...(secrets[key] as PlainObject) };
    case 'listField':
      if (!publicValue) return null;
      return (publicValue as PlainObject[]).flatMap((item) => {
        const secret = secrets[listAccount(key, item[spec.idField])];
        return secret === undefined ? [] : [{ ...item, [spec.field]: secret }];
      });
  }
}

/** Keychain accounts that belong to a stored value. */
export function secretAccounts(key: string, publicValue: unknown): string[] {
  const spec = SECRET_SPECS[key];
  if (!spec) return [];

  if (spec.kind === 'listField') {
    return ((publicValue ?? []) as PlainObject[]).map((item) =>
      listAccount(key, item[spec.idField])
    );
  }
  return [key];
}
