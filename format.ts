// Numbers, sizes and times as the footer, the transcript and /cache-keeper write them.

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

export function formatTokens(count: number): string {
	return count >= 1000 ? `${Math.round(count / 1000)}k` : String(count);
}

/** A context window: "1M", "1.05M", "200k". */
export function formatWindow(tokens: number): string {
	return tokens >= 1_000_000 ? `${Number((tokens / 1_000_000).toPrecision(3))}M` : formatTokens(tokens);
}

export function formatDuration(ms: number): string {
	return ms >= 120_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`;
}
