// Direct Codex on Pi's default WebSocket: Pi's turns stay on it as Pi sends them, and every request of this extension's
// (the keep-warm refresh, a manual /compact, the compaction before the cache expires) is one checked POST over SSE that
// repeats the turn's own request. Each test runs Pi's real session, runtime and Codex adapter (codex-session.ts).
// Whatever can't be verified sends nothing: another address or provider, a continued or changed request, another
// account, a redirect, a second POST, and an answer without its receipt. The checks one by one: codex-turn.test.ts.
import assert from "node:assert/strict";
import test from "node:test";
import type { Payload } from "../src/cached-request.ts";
import { type CodexWindow, LIFETIME_S, withCodexSession } from "./codex-session.ts";

const { CODEX_REFUSED, CODEX_SSE_URL } = await import("../src/codex-sse.ts");

const KEEP_WARM = { keepWarmMinutes: 120, compactBeforeExpiry: false };
const BEFORE_EXPIRY = { keepWarmMinutes: 0, compactBeforeExpiry: true };
const MANUAL = { keepWarmMinutes: 0, compactBeforeExpiry: false };

/** Two turns, so that a compaction has something to summarize. */
const twoTurns = async (w: CodexWindow) => {
	await w.turn("Read the change.");
	await w.turn("Continue.");
};
/** Pi stays idle until the last seconds of the cache's life. */
const idleToExpiry = (w: CodexWindow) => w.idle(LIFETIME_S - 5);

/** The three requests this extension sends, each started the way a session does. */
const ACTIONS = {
	"keep-warm refresh": { keeper: KEEP_WARM, run: idleToExpiry },
	"manual /compact": { keeper: MANUAL, run: (w: CodexWindow) => w.session.compact() },
	"compaction before expiry": { keeper: BEFORE_EXPIRY, run: idleToExpiry },
} as const;
const actions = Object.entries(ACTIONS);

// ---------------------------------------------------------------------------------------------- what is sent

for (const transport of [undefined, "auto", "websocket", "websocket-cached"]) {
	for (const [action, { keeper, run }] of actions) {
		test(`${transport ?? "default"} transport: a ${action} leaves once over SSE, and Pi's turns stay on the WebSocket`, async () => {
			await withCodexSession({ transport, keeper }, async (w) => {
				await twoTurns(w);
				const { frames, posts, sockets } = w.codex;
				assert.equal(posts.length, 0, "no turn left over HTTP");
				assert.equal(frames.length, 2);
				assert.equal(sockets.length, 1, "both turns share one socket");
				// Pi's own delta over a cached connection is untouched.
				assert.equal(frames[1]!.previous_response_id, transport === "websocket" ? undefined : "resp_1");

				await run(w);
				assert.equal(posts.length, 1, "one POST");
				const post = posts[0]!;
				assert.equal(post.url, CODEX_SSE_URL);
				assert.equal(post.redirect, "error");
				assert.equal(post.headers.get("accept"), "text/event-stream");
				assert.equal(post.headers.get("chatgpt-account-id"), sockets[0]!.headers["chatgpt-account-id"]);
				assert.equal(post.body.previous_response_id, undefined, "the whole request, never a continuation");
				assert.equal(post.body.prompt_cache_key, frames[0]!.prompt_cache_key);
				// The first turn's frame carried its whole input: the POST begins with it, item for item.
				assert.deepEqual(post.body.input.slice(0, frames[0]!.input.length), frames[0]!.input);
				for (const field of ["model", "instructions", "tools", "reasoning", "text", "store"])
					assert.deepEqual(post.body[field], frames[1]![field], field);
				if (action === "keep-warm refresh") {
					assert.equal(post.body.max_output_tokens, 16);
					assert.equal(w.compaction(), undefined);
				} else {
					assert.ok(post.body.max_output_tokens >= 16_000);
					assert.equal(w.compaction()?.fromHook, true, "Pi keeps this extension's summary");
				}

				await w.turn("And now?");
				assert.equal(posts.length, 1, "the next turn leaves over the WebSocket again");
				assert.equal(frames.length, 3);
			});
		});
	}
}

test("explicit SSE: every turn and each of the three requests leaves over HTTP", async (t) => {
	for (const [action, { keeper, run }] of actions) {
		await t.test(action, () =>
			withCodexSession({ transport: "sse", keeper }, async (w) => {
				await twoTurns(w);
				assert.deepEqual([w.codex.posts.length, w.codex.sockets.length], [2, 0]);
				await run(w);
				assert.equal(w.codex.posts.length, 3);
				assert.equal(w.codex.posts[2]!.redirect, "error");
				assert.equal(w.codex.sockets.length, 0);
			}),
		);
	}
});

test("a turn Pi sent over SSE because no WebSocket opened is repeated from that request", async () => {
	await withCodexSession({ keeper: KEEP_WARM }, async (w) => {
		w.codex.refuseSockets = true;
		await w.turn("Read the change.");
		assert.deepEqual([w.codex.posts.length, w.codex.frames.length], [1, 0]);
		await idleToExpiry(w);
		assert.equal(w.codex.posts.length, 2);
		assert.deepEqual(w.codex.posts[1]!.body, { ...w.codex.posts[0]!.body, max_output_tokens: 16 });
	});
});

test("a renewed token of the same account keeps the cache warm for as long as Pi is idle", async () => {
	await withCodexSession({ keeper: KEEP_WARM }, async (w) => {
		await w.turn("Read the change.");
		await idleToExpiry(w);
		await w.signIn("acct-first", 2);
		await idleToExpiry(w);
		assert.equal(w.codex.posts.length, 2);
		const [first, second] = w.codex.posts;
		assert.notEqual(first!.headers.get("authorization"), second!.headers.get("authorization"));
		assert.deepEqual(first!.body, second!.body);
	});
});

test("compaction before expiry waits for the first turn, then is armed", async () => {
	await withCodexSession({ keeper: BEFORE_EXPIRY }, async (w) => {
		assert.match(await w.status(), /^compact before expiry: .*; waiting on openai-codex\/gpt-6-astra: /m);
		await w.turn("Read the change.");
		assert.match(await w.status(), /^compact before expiry: .*\(armed on openai-codex\/gpt-6-astra; /m);
	});
});

// ---------------------------------------------------------------------------------------------- what is refused

/** An extension loaded before this one that sends `body`, written from the request's `payload`. */
const rewriting = (body: string) =>
	`export default (pi) => pi.on("before_provider_request", ({ payload }) => (${body}));`;

/** A session whose turns can't be repeated: nothing of this extension's leaves, and /cache-keeper names `reason`. */
const refusals: Record<string, { reason: string; o: Omit<Parameters<typeof withCodexSession>[0], "keeper"> }> = {
	"another address in models.json": {
		reason: CODEX_REFUSED.invalidEndpoint,
		o: { provider: { baseUrl: "https://proxy.example/backend-api" } },
	},
	"a provider another extension registered": {
		reason: CODEX_REFUSED.unverifiedHandler,
		o: { after: (pi) => pi.registerProvider("openai-codex", { baseUrl: "https://chatgpt.com/backend-api" }) },
	},
	"a continued request": {
		reason: CODEX_REFUSED.unverified,
		o: { before: rewriting(`{ ...payload, previous_response_id: "resp_other" }`) },
	},
	"a request continued after this extension read it": {
		reason: CODEX_REFUSED.unverified,
		o: {
			after: (pi) =>
				pi.on("before_provider_request", (event) => ({
					...(event.payload as Payload),
					previous_response_id: "resp_other",
				})),
		},
	},
	"a request changed after this extension read it": {
		reason: CODEX_REFUSED.unverified,
		o: {
			after: (pi) =>
				pi.on("before_provider_request", (event) => ({ ...(event.payload as Payload), service_tier: "priority" })),
		},
	},
	"a request without its cache key": {
		reason: CODEX_REFUSED.unverified,
		o: { before: rewriting(`{ ...payload, prompt_cache_key: undefined }`) },
	},
};
for (const [what, { reason, o }] of Object.entries(refusals)) {
	test(`${what}: neither refreshed nor summarized`, async () => {
		for (const [action, { keeper, run }] of actions) {
			await withCodexSession({ ...o, keeper }, async (w) => {
				await twoTurns(w);
				assert.ok((await w.status()).includes(reason), `${action}: ${reason}`);
				await run(w);
				assert.equal(w.codex.posts.length, 0, action);
				assert.ok(w.compaction()?.fromHook !== true, "no summary of this extension's");
			});
		}
	});
}

test("another account signed in after the turn: nothing is sent on it", async () => {
	for (const [action, { keeper, run }] of actions) {
		await withCodexSession({ keeper }, async (w) => {
			await twoTurns(w);
			await w.signIn("acct-second");
			await run(w);
			assert.equal(w.codex.posts.length, 0, action);
			assert.ok(w.compaction()?.fromHook !== true);
		});
	}
});

test("another account signed in while the turn was being sent: the turn belongs to neither", async () => {
	let switchAccount: (() => Promise<void>) | undefined;
	const after = (pi: Parameters<NonNullable<Parameters<typeof withCodexSession>[0]["after"]>>[0]) =>
		pi.on("before_provider_request", async () => switchAccount?.());
	await withCodexSession({ keeper: KEEP_WARM, after }, async (w) => {
		switchAccount = () => w.signIn("acct-second");
		await w.turn("Read the change.");
		assert.ok((await w.status()).includes(CODEX_REFUSED.unverified));
		await idleToExpiry(w);
		assert.equal(w.codex.posts.length, 0);
	});
});

test("a header only Pi's turns carry: nothing is sent without it", async () => {
	const after = (pi: Parameters<NonNullable<Parameters<typeof withCodexSession>[0]["after"]>>[0]) =>
		pi.on("before_provider_headers", (event) => {
			event.headers["x-workspace"] = "one";
		});
	await withCodexSession({ keeper: KEEP_WARM, after }, async (w) => {
		await w.turn("Read the change.");
		assert.equal(w.codex.sockets[0]!.headers["x-workspace"], "one");
		await idleToExpiry(w);
		assert.equal(w.codex.posts.length, 0);
	});
});

test("a turn an earlier extension rewrote is refreshed as it was sent, and no summary with another prefix leaves", async () => {
	const before = rewriting(`{ ...payload, text: { verbosity: "high" } }`);
	await withCodexSession({ keeper: KEEP_WARM, before }, async (w) => {
		await twoTurns(w);
		await idleToExpiry(w);
		assert.deepEqual(w.codex.posts[0]!.body.text, { verbosity: "high" });
		await w.session.compact();
		assert.equal(w.codex.posts.length, 1);
		assert.ok(!w.compaction()?.fromHook);
		assert.match(await w.status(), /strict request field mismatch/);
	});
});

/** How a redirect of this extension's POST shows: `fetch` refuses it, in Node's words or Bun's, or its answer tells. */
const redirects: Record<string, (w: CodexWindow) => Response> = {
	"a redirect Node refused": () => {
		throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
	},
	"a redirect Bun refused": () => {
		throw new TypeError(`UnexpectedRedirect fetching "${CODEX_SSE_URL}"`);
	},
	"a followed redirect": (w) => Object.defineProperty(w.codex.sse(), "redirected", { value: true }),
	"an answer from another address": (w) =>
		Object.defineProperty(w.codex.sse(), "url", { value: "https://other.example/codex/responses" }),
};
/** Answers to this extension's one POST that it neither retries nor uses. */
const badAnswers: Record<string, (w: CodexWindow) => Response> = {
	...redirects,
	"an answer without its receipt": (w) => w.codex.sse("response.done"),
	"a server error": () => new Response("busy", { status: 503 }),
};
for (const [what, answer] of Object.entries(badAnswers)) {
	test(`${what}: one POST, no retry, and no summary from it`, async () => {
		for (const [action, { keeper, run }] of actions) {
			await withCodexSession({ keeper }, async (w) => {
				await twoTurns(w);
				w.codex.onPost = () => answer(w);
				await run(w);
				assert.equal(w.codex.posts.length, 1, action);
				await w.idle(LIFETIME_S);
				assert.equal(w.codex.posts.length, 1, `${action}: nothing more while Pi is idle`);
				assert.ok(w.compaction()?.fromHook !== true);
			});
		}
	});
}

/** Answers this extension's first POST with `answer`, as Pi is idle. Whatever left later would be answered well. */
const answerFirstPost = async (w: CodexWindow, answer: (w: CodexWindow) => Response) => {
	w.codex.onPost = () => answer(w);
	for (let passed = 0; w.codex.posts.length === 0 && passed < LIFETIME_S; passed += 5) await w.idle(5);
	assert.equal(w.codex.posts.length, 1, "the first POST left before the cache expired");
	w.codex.onPost = undefined;
};
const HALTED = /^next compaction: Pi's own compaction, because .* redirected/m;
/** With both timed features on, a failed refresh is followed by a compaction before expiry unless Keeper halts. */
const BOTH = { keepWarmMinutes: 120, compactBeforeExpiry: true };

for (const [what, answer] of Object.entries(redirects)) {
	test(`${what}: neither the compaction before expiry nor /compact leaves until the user's next message`, async () => {
		for (const [first, keeper] of [
			["keep-warm refresh", BOTH],
			["compaction before expiry", BEFORE_EXPIRY],
		] as const) {
			for (const then of ["past expiry", "/compact at once"] as const) {
				const label = `${first}, ${then}`;
				await withCodexSession({ keeper }, async (w) => {
					await twoTurns(w);
					await answerFirstPost(w, answer);
					assert.match(await w.status(), HALTED, label);
					if (then === "past expiry") await w.idle(LIFETIME_S);
					await w.session.compact();
					assert.equal(w.codex.posts.length, 1, label);
					assert.ok(!w.compaction()?.fromHook, `${label}: Pi's own summary`);

					await w.turn("And now?");
					assert.match(await w.status(), /^next compaction: from the cache/m, label);
					await idleToExpiry(w);
					assert.equal(w.codex.posts.length, 2, `${label}: Keeper sends again after the user's message`);
				});
			}
		}
	});
}

test("a redirect thrown from the stream, not answered as Pi's adapter does, stops them as well", async () => {
	for (const keeper of [BOTH, BEFORE_EXPIRY]) {
		await withCodexSession({ keeper }, async (w) => {
			await twoTurns(w);
			const registry = w.session.extensionRunner.modelRegistry;
			const send = registry.streamSimple.bind(registry);
			registry.streamSimple = (...args: unknown[]) => {
				const stream = send(...args);
				const result = stream.result.bind(stream);
				stream.result = async () => {
					const answer = await result();
					if (answer.stopReason === "error") throw new Error(answer.errorMessage);
					return answer;
				};
				return stream;
			};
			await answerFirstPost(w, redirects["a redirect Node refused"]!);
			assert.match(await w.status(), HALTED);
			await w.idle(LIFETIME_S);
			await w.session.compact();
			assert.equal(w.codex.posts.length, 1);
		});
	}
});

test("a refresh that failed without a redirect leaves the compaction before expiry to run", async () => {
	await withCodexSession({ keeper: BOTH }, async (w) => {
		await twoTurns(w);
		await answerFirstPost(w, () => {
			throw new TypeError("fetch failed", { cause: new Error("connect ECONNREFUSED") });
		});
		await idleToExpiry(w);
		assert.equal(w.codex.posts.length, 2);
		assert.equal(w.compaction()?.fromHook, true);
	});
});
