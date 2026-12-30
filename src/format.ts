// Numbers, sizes and times as the footer, the transcript and /cache-keeper write them.

/** The cache's time left: "11h 59m", "59m", "1:30". */
export function formatRemaining(ms: number): string {
	const seconds = Math.max(0, Math.ceil(ms / 1000));
	// A 12-hour cache reads "11h 59m", not "719m".
	if (seconds >= 2 * 3600) {
		const minutes = Math.floor(seconds / 60);
		return minutes % 60 === 0 ? `${minutes / 60}h` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
	}
	if (seconds >= 120) return `${Math.floor(seconds / 60)}m`;
	return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** The footer text: "cache warm · 59m left", then "cache cold · next message full price". */
export function formatCacheStatus(ms: number): string {
	return ms <= 0 ? "cache cold · next message full price" : `cache warm · ${formatRemaining(ms)} left`;
}

/** A token count: "850", "12k". */
export function formatTokens(count: number): string {
	return count >= 1000 ? `${Math.round(count / 1000)}k` : String(count);
}

/**
 * The share of a prompt read from the cache, in whole percent rounded down: "99%", "0%"; "<1%" for a read too small to
 * reach one percent, so a prompt that read from the cache never reads as 0%. `prompt` is above zero.
 */
export function cachedPercent(read: number, prompt: number): string {
	const percent = Math.floor((100 * read) / prompt);
	return percent === 0 && read > 0 ? "<1%" : `${percent}%`;
}

/** A context window: "1M", "1.05M", "200k". */
export function formatWindow(tokens: number): string {
	return tokens >= 1_000_000 ? `${Number((tokens / 1_000_000).toPrecision(3))}M` : formatTokens(tokens);
}

/** A duration: "45 s", "3 min", "12 h" (whole hours from two hours, as the cache's time left reads them). */
export function formatDuration(ms: number): string {
	const minutes = Math.round(ms / 60_000);
	if (ms >= 2 * 3_600_000 && minutes % 60 === 0) return `${minutes / 60} h`;
	return ms >= 120_000 ? `${minutes} min` : `${Math.round(ms / 1000)} s`;
}
