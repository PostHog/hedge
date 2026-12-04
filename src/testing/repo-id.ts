const ids = new Map<string, number>();

export async function idPerName(repository: string): Promise<number> {
  const key = repository.toLowerCase();
  if (!ids.has(key)) ids.set(key, ids.size + 1);
  return ids.get(key)!;
}
