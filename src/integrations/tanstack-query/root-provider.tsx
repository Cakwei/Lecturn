import { QueryClient } from "@tanstack/react-query";

const CACHE_STORAGE_KEY = "lecture_transcribe.query_cache_v1";
const PERSISTED_ROOT_KEYS = new Set(["lectures", "segments", "summaries"]);

interface PersistedEntry {
	queryKey: readonly unknown[];
	data: unknown;
	dataUpdatedAt: number;
}

function hydrateCache(queryClient: QueryClient): void {
	if (typeof window === "undefined") return;
	try {
		const raw = window.localStorage.getItem(CACHE_STORAGE_KEY);
		if (!raw) return;
		const entries = JSON.parse(raw) as PersistedEntry[];
		for (const entry of entries) {
			if (
				!Array.isArray(entry.queryKey) ||
				entry.queryKey.length === 0 ||
				!PERSISTED_ROOT_KEYS.has(String(entry.queryKey[0])) ||
				entry.data === undefined
			) {
				continue;
			}
			queryClient.setQueryData(entry.queryKey, entry.data, {
				updatedAt: entry.dataUpdatedAt,
			});
		}
	} catch {
		// Ignore corrupted cache
	}
}

function attachCachePersistence(queryClient: QueryClient): void {
	if (typeof window === "undefined") return;
	let timer: ReturnType<typeof setTimeout> | null = null;

	queryClient.getQueryCache().subscribe(() => {
		if (timer) clearTimeout(timer);
		timer = setTimeout(() => {
			try {
				const entries: PersistedEntry[] = [];
				for (const query of queryClient.getQueryCache().getAll()) {
					const rootKey = String(query.queryKey[0] ?? "");
					if (
						!PERSISTED_ROOT_KEYS.has(rootKey) ||
						query.state.status !== "success" ||
						query.state.data === undefined
					) {
						continue;
					}
					entries.push({
						queryKey: query.queryKey,
						data: query.state.data,
						dataUpdatedAt: query.state.dataUpdatedAt,
					});
				}
				window.localStorage.setItem(CACHE_STORAGE_KEY, JSON.stringify(entries));
			} catch {
				// Ignore storage quota errors on very large transcripts
			}
		}, 400);
	});
}

export function getContext() {
	const queryClient = new QueryClient({
		defaultOptions: {
			queries: {
				staleTime: 5 * 60 * 1000,
				gcTime: 30 * 60 * 1000,
				refetchOnWindowFocus: false,
			},
		},
	});

	hydrateCache(queryClient);
	attachCachePersistence(queryClient);

	return {
		queryClient,
	};
}
export default function TanstackQueryProvider() {}
