export const sharedUserScopes = ["reactions:read"];

const scopeSlackAddsToEveryUserToken = "identify";

export const isSharedUserScopeSet = (scopes: unknown) =>
  Array.isArray(scopes) && scopes.length === sharedUserScopes.length && sharedUserScopes.every((scope) => scopes.includes(scope));

export const scopesBeyondReading = (scopes: string[]) =>
  scopes.filter((scope) => scope !== scopeSlackAddsToEveryUserToken && !sharedUserScopes.includes(scope));

export const isReadOnlyUserGrant = (scopes: unknown): scopes is string[] =>
  Array.isArray(scopes) && scopes.every((scope) => typeof scope === "string") && sharedUserScopes.every((scope) => scopes.includes(scope)) && scopesBeyondReading(scopes).length === 0;
