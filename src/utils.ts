import type { Usage } from "@earendil-works/pi-ai";

/** Cancel only this wait, leaving the operation ahead of it in the queue. */
export function abortable<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return promise;
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		const abort = () => reject(signal.reason ?? new Error("cancelled"));
		signal.addEventListener("abort", abort, { once: true });
		promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
	});
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function addUsage(total: Usage | undefined, usage: Usage): Usage;
export function addUsage(total: Usage | undefined, usage: Usage | undefined): Usage | undefined;
export function addUsage(total: Usage | undefined, usage: Usage | undefined): Usage | undefined {
	if (!usage) return total;
	if (!total) return { ...usage, cost: { ...usage.cost } };
	const combined: Usage = { ...total, cost: { ...total.cost } };
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h", "reasoning", "imageOutput", "totalTokens"] as const) {
		if (usage[key] !== undefined) combined[key] = (combined[key] ?? 0) + usage[key];
	}
	for (const key of ["input", "output", "cacheRead", "cacheWrite", "total"] as const) {
		combined.cost[key] += usage.cost[key];
	}
	if (combined.cost.totalFromProvider !== undefined || usage.cost.totalFromProvider !== undefined) {
		combined.cost.totalFromProvider = combined.cost.totalFromProvider === true && usage.cost.totalFromProvider === true;
	}
	return combined;
}

export function lruSet<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
	map.delete(key);
	map.set(key, value);
	while (map.size > max) {
		const oldest = map.keys().next();
		if (oldest.done) break;
		map.delete(oldest.value);
	}
}

export function lruAdd<T>(set: Set<T>, value: T, max: number): void {
	set.delete(value);
	set.add(value);
	while (set.size > max) {
		const oldest = set.values().next();
		if (oldest.done) break;
		set.delete(oldest.value);
	}
}
