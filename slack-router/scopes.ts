export const sharedUserScopes = ["reactions:read"];

const scopeSlackAddsToEveryUserToken = "identify";

export const readOnlyGrantScopes = [...sharedUserScopes, scopeSlackAddsToEveryUserToken];

export const isSharedUserScopeSet = (scopes: unknown) =>
  Array.isArray(scopes) && scopes.length === sharedUserScopes.length && sharedUserScopes.every((scope) => scopes.includes(scope));

export const isReadOnlyUserGrant = (scopes: unknown) =>
  Array.isArray(scopes) && scopes.filter((scope) => scope === scopeSlackAddsToEveryUserToken).length <= 1 && isSharedUserScopeSet(scopes.filter((scope) => scope !== scopeSlackAddsToEveryUserToken));

export const scopesBeyondReading = (scopes: string[]) =>
  scopes.filter((scope) => scope !== scopeSlackAddsToEveryUserToken && !sharedUserScopes.includes(scope));
