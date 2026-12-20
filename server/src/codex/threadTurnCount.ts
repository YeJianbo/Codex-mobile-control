type TurnPage = {
  data: Array<{id: string}>;
  nextCursor?: string | null;
};

const counts = new Map<string, {latestId: string; total: number}>();

/** Read native turn metadata only. On append, stop at the previous newest turn. */
export async function readCodexTurnCount(
  client: {request(method: string, params: unknown): Promise<unknown>},
  threadId: string,
): Promise<number> {
  const cached = counts.get(threadId);
  const ids = new Set<string>();
  let latestId: string | undefined;
  let total = 0;
  let cursor: string | undefined;
  let foundAnchor = false;
  const seenCursors = new Set<string>();
  do {
    const page = await client.request('thread/turns/list', {
      threadId, limit: 100, sortDirection: 'desc', itemsView: 'notLoaded',
      ...(cursor ? {cursor} : {}),
    }) as TurnPage;
    latestId ??= page.data[0]?.id;
    for (const turn of page.data) {
      if (cached && turn.id === cached.latestId) {
        total = ids.size + cached.total;
        foundAnchor = true;
        break;
      }
      ids.add(turn.id);
    }
    if (foundAnchor) break;
    cursor = page.nextCursor || undefined;
    if (cursor && seenCursors.has(cursor)) break;
    if (cursor) seenCursors.add(cursor);
  } while (cursor);
  if (!foundAnchor) total = ids.size;
  counts.delete(threadId);
  if (latestId) counts.set(threadId, {latestId, total});
  if (counts.size > 256) counts.delete(counts.keys().next().value!);
  return total;
}
