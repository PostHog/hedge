export const sharedUserScopes = ["reactions:read"];

export const isSharedUserScopeSet = (scopes: unknown) =>
  Array.isArray(scopes) && scopes.length === sharedUserScopes.length && sharedUserScopes.every((scope) => scopes.includes(scope));
