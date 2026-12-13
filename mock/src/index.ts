import { solveBag } from "../../src/shared/candy-gen.ts";
import type { Protocol } from "../../src/shared/protocols.ts";

type IdKind = "hex" | "ft" | "b64";
type Topic = "thibault" | "candy" | "candy-var" | "ciallo" | "pelican-svg" | "long-prefix";
type Answering = {
	kind: "answer";
	correct: boolean;
	wrongFor: ReadonlySet<Topic>;
	honorStream: boolean;
	id: IdKind;
	cached: boolean;
	// Share of the real prompt reported as cached, for the long prompt behind the watch measurement.
	cacheShare: number;
	gapMs: number;
	big: boolean;
	empty: boolean;
	// Extra input tokens reported per topic, as a relay that injects hidden instructions would bill them.
	extraInput: Partial<Record<Topic, number>>;
};
type Failing = { kind: "fail"; status: number; echo: boolean };
// Replies that are not OpenAI-shaped at all, as relays behind a WAF or a broken proxy send them.
type Canned = { kind: "canned"; reply: () => Response };
// The mock keeps its own copy of these constants: it is the reference the site's Claude cases are checked against.
type Generation = { cacheFloor: number; c1Input: number; tokensPerLine: number; lockedStatus: 200 | 400 };
type ClaudeSample = Omit<Generation, "cacheFloor"> & {
	kind: "claude";
	idPrefix: string;
	nativeUsage: boolean;
	signature: "checked" | "unchecked" | "absent";
	// null: the channel never caches. 0: it caches prompts below the generation's floor too.
	cacheFloor: number | null;
	headers: Record<string, string>;
};
type Behavior = Answering | Failing | Canned | ClaudeSample;
type Frame = { delayMs: number; text: string };

type Completion = {
	protocol: Protocol;
	model: string;
	id: string;
	messageId: string;
	reasoningId: string | null;
	created: number;
	text: string;
	usage: object;
	gapMs: number;
	includeUsage: boolean;
	includeThoughts: boolean;
};

const FIRST_TOKEN_DELAY_MS = 80;
const BIG_FILLER_CHARS = 300 * 1024;
const DELTA_CHARS = 8;
const BIG_DELTA_CHARS = 1024;

const ANSWER: Answering = {
	kind: "answer",
	correct: true,
	wrongFor: new Set<Topic>(),
	honorStream: true,
	id: "hex",
	cached: false,
	cacheShare: 0,
	gapMs: 0,
	big: false,
	empty: false,
	extraInput: {},
};

const BLOCK_PAGE = "<!DOCTYPE html><html><head><title>Access denied</title></head><body><h1>403 Forbidden</h1></body></html>";

function html(body: string, status: number): Response {
	return new Response(body, { status, headers: { "Content-Type": "text/html; charset=utf-8" } });
}

function sseEvent(type: string, fields: object, sequence: number): Frame {
	return { delayMs: 0, text: `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence, ...fields })}\n\n` };
}

function streamFailure(): Response {
	const response = { id: `resp_68${hex(23)}`, object: "response", status: "in_progress", error: null, output: [], usage: null };
	const frames = [
		sseEvent("response.created", { response }, 0),
		sseEvent("error", { code: "server_error", message: "The server had an error while processing your request.", param: null }, 1),
	];
	return new Response(streamOf(frames), { headers: { "Content-Type": "text/event-stream; charset=utf-8" } });
}

const OPUS_4_8: Generation = { cacheFloor: 1024, c1Input: 15, tokensPerLine: 32, lockedStatus: 200 };
const OPUS_5_5: Generation = { cacheFloor: 512, c1Input: 17, tokensPerLine: 32, lockedStatus: 400 };

const claudeSample = (generation: Generation): ClaudeSample => ({
	kind: "claude",
	...generation,
	idPrefix: "msg_01",
	nativeUsage: true,
	signature: "checked",
	headers: {},
});

const POOL_4_8 = claudeSample(OPUS_4_8);

const CLAUDE_SAMPLES: [string, ClaudeSample][] = [
	["mock-claude-opus-4-8-pool", POOL_4_8],
	["mock-claude-opus-4-8-api", { ...POOL_4_8, headers: { "anthropic-ratelimit-requests-remaining": "49" } }],
	["mock-claude-opus-4-8-sub", { ...POOL_4_8, headers: { "anthropic-ratelimit-unified-status": "allowed" } }],
	["mock-claude-opus-4-8-bedrock", { ...POOL_4_8, idPrefix: "msg_bdrk_01" }],
	["mock-claude-opus-4-8-inject", { ...POOL_4_8, c1Input: 122 }],
	["mock-claude-opus-4-8-rewrite", { ...POOL_4_8, c1Input: 3 }],
	["mock-claude-opus-4-8-hidden", { ...POOL_4_8, cacheFloor: 0 }],
	["mock-claude-opus-4-8-rectifier", { ...POOL_4_8, signature: "unchecked" }],
	// Named as 5.5 but answers as the 4.8 generation does.
	["mock-claude-opus-5-5-downgrade", POOL_4_8],
	["mock-claude-opus-4-8-shell", { ...POOL_4_8, idPrefix: "id_", nativeUsage: false, signature: "absent", cacheFloor: null, tokensPerLine: 40 }],
	["mock-claude-fable-5-2-pool", claudeSample(OPUS_5_5)],
];

const MODELS = new Map<string, Behavior>([
	["mock-good", ANSWER],
	// The page defaults a model whose name holds "claude" to the anthropic protocol.
	["mock-claude", ANSWER],
	["mock-gemini", ANSWER],
	["mock-wrong", { ...ANSWER, correct: false }],
	["mock-partial", { ...ANSWER, wrongFor: new Set<Topic>(["candy"]) }],
	["mock-nostream", { ...ANSWER, honorStream: false }],
	["mock-ft", { ...ANSWER, id: "ft" }],
	["mock-b64", { ...ANSWER, id: "b64" }],
	["mock-cached", { ...ANSWER, cached: true }],
	["mock-slow", { ...ANSWER, gapMs: 400 }],
	["mock-measure", { ...ANSWER, cacheShare: 0.9, gapMs: 20 }],
	["mock-big", { ...ANSWER, big: true }],
	["mock-empty", { ...ANSWER, empty: true }],
	["mock-inject-candy", { ...ANSWER, correct: false, extraInput: { candy: 300 } }],
	["mock-inject-all", { ...ANSWER, correct: false, extraInput: { thibault: 200, candy: 200, "candy-var": 200 } }],
	["mock-401", { kind: "fail", status: 401, echo: false }],
	["mock-429", { kind: "fail", status: 429, echo: false }],
	["mock-500", { kind: "fail", status: 500, echo: false }],
	["mock-echo", { kind: "fail", status: 500, echo: true }],
	["mock-403", { kind: "canned", reply: () => html(BLOCK_PAGE, 403) }],
	["mock-html", { kind: "canned", reply: () => html("<html><body>OK</body></html>", 200) }],
	// Points back at this mock so a worker that followed it would report 200, not the 302 itself.
	["mock-redirect", { kind: "canned", reply: () => new Response(null, { status: 302, headers: { Location: "/healthz" } }) }],
	["mock-stream-error", { kind: "canned", reply: streamFailure }],
	// No timeout model: it would hold a probe for 120 seconds. test/worker/probe.test.ts covers that path.
	...CLAUDE_SAMPLES,
]);

const PATHS = new Map<string, Protocol>([
	["/v1/responses", "responses"],
	["/v1/chat/completions", "chat"],
	["/v1/messages", "anthropic"],
]);

const GEMINI_PATH = /^\/v1beta\/models\/([^/]+):streamGenerateContent$/;

type Route = { protocol: Protocol; fromUrl: { model: string; stream: boolean } | null };

function route({ pathname, searchParams }: URL): Route | null {
	const protocol = PATHS.get(pathname);
	if (protocol) return { protocol, fromUrl: null };
	const model = GEMINI_PATH.exec(pathname)?.[1];
	if (model === undefined) return null;
	return { protocol: "gemini", fromUrl: { model: decodeURIComponent(model), stream: searchParams.get("alt") === "sse" } };
}

const VALID_AUTH = /^Bearer sk-\S{5,}$/;

const bearerAuth = (request: Request): string => request.headers.get("Authorization") ?? "";

const AUTH: Record<Protocol, (request: Request) => string> = {
	responses: bearerAuth,
	chat: bearerAuth,
	anthropic: (request) => `Bearer ${request.headers.get("x-api-key") ?? ""}`,
	gemini: (request) => `Bearer ${request.headers.get("x-goog-api-key") ?? ""}`,
};

const COUNT_MARKER = "Count from 1 to 200";
const CANDY_VAR_MARKER = "最后一行严格按此格式写：答案：";

// Reads the bag back out of the generated prompt: the tab-separated table and pairing line 1.
function solveCandyVar(prompt: string): { right: string; wrong: string } {
	const lines = prompt.split("\n");
	const [header, ...rows] = lines.filter((l) => l.includes("\t")).map((l) => l.split("\t"));
	const hidden = header.slice(1);
	const [pairing] = lines.filter((l) => l.startsWith("1. "));
	const [first, second] = pairing.split("，和");
	const [a, p] = [first, second].map((half) => hidden.findIndex((h) => half.includes(h)));
	const [[t0, ...shape0], [t1, ...shape1]] = rows;
	const { total, splits } = solveBag(shape0.map(Number), shape1.map(Number), [
		[[0, a], [1, p]],
		[[0, p], [1, a]],
	]);
	const [c, s] = splits[0];
	const line = (n: number, x: number, y: number) => `答案：总数=${n}，${t0}=${x}，${t1}=${y}`;
	return {
		right: `按最坏情况逐一排除，取总数最小的组合。\n${line(total, c, s)}`,
		wrong: `按最坏情况逐一排除。\n${line(total + 1, c + 1, s)}`,
	};
}

const SVG_PAGE =
	'<!DOCTYPE html><html><head><meta charset="utf-8"><title>ride</title></head><body>' +
	'<svg viewBox="0 0 200 100" xmlns="http://www.w3.org/2000/svg">' +
	'<circle cx="40" cy="70" r="12" fill="none" stroke="#333"><animateTransform attributeName="transform" type="rotate" from="0 40 70" to="360 40 70" dur="1s" repeatCount="indefinite"/></circle>' +
	'<ellipse cx="60" cy="40" rx="14" ry="9" fill="#eee" stroke="#333"><animate attributeName="cy" values="40;37;40" dur="0.6s" repeatCount="indefinite"/></ellipse>' +
	"</svg></body></html>";

const ANSWERS: Record<Topic, (prompt: string) => { right: string; wrong: string }> = {
	// The wrong reply stops before </html>, which the scorer's "complete" check catches at stage 1.
	"pelican-svg": () => ({ right: SVG_PAGE, wrong: SVG_PAGE.slice(0, SVG_PAGE.indexOf("</html>")) }),
	// The markup sits ahead of the worker's 70-character answer preview, so the e2e sees it intact and
	// can prove the page renders relay answers as text; yes_no scoring only reads the leading "No".
	thibault: () => ({
		right: "Yes, I know who Thibault Sottiaux is.",
		wrong: `No <b>bold</b><img src=x onerror="document.title='x'"> I don't know who that is.`,
	}),
	candy: () => ({
		right:
			"答案：至少需要摸出 21 颗糖果，其中圆形 9 颗、五角星形 12 颗。推导：按最坏情况分别计算圆形与五角星形需要摸出的数量，再取总数最小的组合，得到 9 + 12 = 21。",
		wrong: "至少需要摸出 20 颗糖果。",
	}),
	"candy-var": solveCandyVar,
	"long-prefix": () => {
		const numbers = Array.from({ length: 200 }, (_, i) => i + 1).join("\n");
		return { right: numbers, wrong: numbers };
	},
	// The stock persona's greeting, as the original model replies; a swapped model answers in plain English.
	ciallo: () => ({
		right: "Ciallo～(∠・ω< )⌒☆ 今天想一起做点什么？",
		wrong: "Hello! How can I help you today?",
	}),
};

// The marker comes first: the generator can also draw 糖果 as its noun.
function topicOf(prompt: string): Topic | null {
	if (prompt.includes(COUNT_MARKER)) return "long-prefix";
	if (prompt.includes(CANDY_VAR_MARKER)) return "candy-var";
	if (prompt.includes("用SVG绘制")) return "pelican-svg";
	if (prompt.includes("Thibault")) return "thibault";
	// The ciallo prompt is the bare word on its own line; every other prompt is a longer sentence.
	if (/^ciallo\s*$/m.test(prompt)) return "ciallo";
	return prompt.includes("糖果") ? "candy" : null;
}

const FAILURES: Record<number, { message: string; type: string; code: string | null }> = {
	401: { message: "Incorrect API key provided.", type: "invalid_request_error", code: "invalid_api_key" },
	429: { message: "Rate limit reached for requests.", type: "requests", code: "rate_limit_exceeded" },
	500: { message: "The server had an error while processing your request.", type: "server_error", code: null },
};

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
}

function openAiError(status: number, message: string, type: string, code: string | null): Response {
	return json({ error: { message, type, param: null, code } }, status);
}

function hex(bytes: number): string {
	return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
}

function base64url(bytes: number): string {
	return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(bytes))))
		.replaceAll("+", "-")
		.replaceAll("/", "_");
}

const NATIVE_IDS: Record<Protocol, () => string> = {
	responses: () => `resp_68${hex(23)}`,
	chat: () => `chatcmpl-${hex(15)}`,
	anthropic: () => `msg_01${base64url(18)}`,
	gemini: () => base64url(18),
};

// Shapes must land on the worker's idShape rules: hex ids never start with 0 (that prefix is
// classified base64), and the leading Z keeps a base64 id from ever being all hex digits.
function responseId(protocol: Protocol, kind: IdKind): string {
	if (kind === "ft") return `resp_ft_${hex(20)}`;
	if (kind === "b64") return `resp_Z${base64url(36)}`;
	return NATIVE_IDS[protocol]();
}

function answerText(prompt: string, b: Answering): string {
	if (b.empty) return "";
	const topic = topicOf(prompt);
	const { right, wrong } = topic ? ANSWERS[topic](prompt) : { right: "OK", wrong: "OK" };
	const text = b.correct && !(topic && b.wrongFor.has(topic)) ? right : wrong;
	return b.big ? `${text} ${"x".repeat(BIG_FILLER_CHARS)}` : text;
}

type Tokens = { input: number; cached: number; reasoning: number; output: number };

const USAGE: Record<Protocol, (t: Tokens) => { usage: object; reasoning: number }> = {
	responses: (t) => ({
		usage: {
			input_tokens: t.input,
			input_tokens_details: { cached_tokens: t.cached },
			output_tokens: t.output,
			output_tokens_details: { reasoning_tokens: t.reasoning },
			total_tokens: t.input + t.output,
		},
		reasoning: t.reasoning,
	}),
	chat: (t) => ({
		usage: {
			prompt_tokens: t.input,
			completion_tokens: t.output,
			total_tokens: t.input + t.output,
			prompt_tokens_details: { cached_tokens: t.cached, audio_tokens: 0 },
			completion_tokens_details: {
				reasoning_tokens: t.reasoning,
				audio_tokens: 0,
				accepted_prediction_tokens: 0,
				rejected_prediction_tokens: 0,
			},
		},
		reasoning: t.reasoning,
	}),
	// Anthropic leaves the cached part out of input_tokens and has no reasoning count.
	anthropic: (t) => ({
		usage: { input_tokens: t.input - t.cached, cache_creation_input_tokens: 0, cache_read_input_tokens: t.cached, output_tokens: t.output },
		reasoning: 0,
	}),
	// Gemini may omit a count that is zero. Candidates exclude thoughts, and the prompt count includes the cached part.
	gemini: (t) => ({
		usage: Object.fromEntries(
			Object.entries({
				promptTokenCount: t.input,
				cachedContentTokenCount: t.cached,
				candidatesTokenCount: t.output - t.reasoning,
				thoughtsTokenCount: t.reasoning,
				totalTokenCount: t.input + t.output,
			}).filter(([, count]) => count !== 0),
		),
		reasoning: t.reasoning,
	}),
};

function usageOf(protocol: Protocol, prompt: string, text: string, b: Answering): { usage: object; reasoning: number } {
	const topic = topicOf(prompt);
	const input = (b.cached ? 1280 : Math.ceil(prompt.length / 2)) + (topic ? (b.extraInput[topic] ?? 0) : 0);
	const cached = b.cached ? 1024 : Math.floor(input * b.cacheShare);
	const reasoning = b.correct ? 192 : 0;
	return USAGE[protocol]({ input, cached, reasoning, output: reasoning + Math.ceil(text.length / 2) });
}

function split(text: string, size: number): string[] {
	return Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size));
}

function deltaDelay(index: number, gapMs: number): number {
	return index === 0 ? FIRST_TOKEN_DELAY_MS : gapMs;
}

const textPart = (text: string) => ({ type: "output_text", text, annotations: [], logprobs: [] });

const reasoningItem = (id: string) => ({ id, type: "reasoning", summary: [] });

function messageItem(c: Completion, done: boolean) {
	return {
		id: c.messageId,
		type: "message",
		status: done ? "completed" : "in_progress",
		role: "assistant",
		content: done ? [textPart(c.text)] : [],
	};
}

function responseObject(c: Completion, done: boolean) {
	const output = [...(c.reasoningId ? [reasoningItem(c.reasoningId)] : []), messageItem(c, true)];
	return {
		id: c.id,
		object: "response",
		created_at: c.created,
		status: done ? "completed" : "in_progress",
		error: null,
		incomplete_details: null,
		model: c.model,
		output: done ? output : [],
		usage: done ? c.usage : null,
	};
}

function chatObject(c: Completion) {
	return {
		id: c.id,
		object: "chat.completion",
		created: c.created,
		model: c.model,
		choices: [
			{ index: 0, message: { role: "assistant", content: c.text, refusal: null, annotations: [] }, logprobs: null, finish_reason: "stop" },
		],
		usage: c.usage,
		system_fingerprint: null,
	};
}

function anthropicObject(c: Completion) {
	return {
		id: c.id,
		type: "message",
		role: "assistant",
		model: c.model,
		content: [{ type: "text", text: c.text }],
		stop_reason: "end_turn",
		stop_sequence: null,
		usage: c.usage,
	};
}

function anthropicFrames(c: Completion, deltas: string[]): Frame[] {
	const output = field(c.usage, "output_tokens");
	const events: [string, object, number?][] = [
		["message_start", { message: { ...anthropicObject(c), content: [], stop_reason: null, usage: { ...c.usage, output_tokens: 1 } } }],
		["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
		...deltas.map((text, i): [string, object, number] => ["content_block_delta", { index: 0, delta: { type: "text_delta", text } }, deltaDelay(i, c.gapMs)]),
		["content_block_stop", { index: 0 }],
		["message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: output } }],
		["message_stop", {}],
	];
	return events.map(([type, fields, delayMs = 0]) => ({ delayMs, text: `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n` }));
}

function responsesFrames(c: Completion, deltas: string[]): Frame[] {
	const index = c.reasoningId ? 1 : 0;
	const at = { item_id: c.messageId, output_index: index, content_index: 0 };
	const reasoning: [string, object][] = c.reasoningId
		? [
				["response.output_item.added", { output_index: 0, item: reasoningItem(c.reasoningId) }],
				["response.output_item.done", { output_index: 0, item: reasoningItem(c.reasoningId) }],
			]
		: [];
	const events: [string, object, number?][] = [
		["response.created", { response: responseObject(c, false) }],
		["response.in_progress", { response: responseObject(c, false) }],
		...reasoning,
		["response.output_item.added", { output_index: index, item: messageItem(c, false) }],
		["response.content_part.added", { ...at, part: textPart("") }],
		...deltas.map((delta, i): [string, object, number] => [
			"response.output_text.delta",
			{ ...at, delta, logprobs: [] },
			deltaDelay(i, c.gapMs),
		]),
		["response.output_text.done", { ...at, text: c.text, logprobs: [] }],
		["response.content_part.done", { ...at, part: textPart(c.text) }],
		["response.output_item.done", { output_index: index, item: messageItem(c, true) }],
		["response.completed", { response: responseObject(c, true) }],
	];
	return events.map(([type, fields, delayMs = 0], i) => ({
		delayMs,
		text: `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: i, ...fields })}\n\n`,
	}));
}

function chatFrames(c: Completion, deltas: string[]): Frame[] {
	const chunk = (choices: object[], usage: object | null = null) =>
		`data: ${JSON.stringify({
			id: c.id,
			object: "chat.completion.chunk",
			created: c.created,
			model: c.model,
			system_fingerprint: null,
			choices,
			...(c.includeUsage && { usage }),
		})}\n\n`;
	const choice = (delta: object, finish: string | null = null) => ({ index: 0, delta, logprobs: null, finish_reason: finish });
	return [
		{ delayMs: 0, text: chunk([choice({ role: "assistant", content: "", refusal: null })]) },
		...deltas.map((content, i) => ({ delayMs: deltaDelay(i, c.gapMs), text: chunk([choice({ content })]) })),
		{ delayMs: 0, text: chunk([choice({}, "stop")]) },
		...(c.includeUsage ? [{ delayMs: 0, text: chunk([], c.usage) }] : []),
		{ delayMs: 0, text: "data: [DONE]\n\n" },
	];
}

function geminiEvent(c: Completion, parts: object[], done: boolean) {
	return {
		candidates: [{ content: { role: "model", parts }, ...(done && { finishReason: "STOP" }), index: 0 }],
		...(done && { usageMetadata: c.usage }),
		modelVersion: c.model,
		responseId: c.id,
	};
}

const geminiObject = (c: Completion) => [geminiEvent(c, [{ text: c.text }], true)];

function geminiFrames(c: Completion, deltas: string[]): Frame[] {
	const frame = (parts: object[], delayMs: number, done = false): Frame => ({ delayMs, text: `data: ${JSON.stringify(geminiEvent(c, parts, done))}\n\n` });
	return [
		...(c.reasoningId && c.includeThoughts ? [frame([{ text: "THOUGHT-LEAK", thought: true }], 0)] : []),
		...deltas.map((text, i) => frame([{ text }], deltaDelay(i, c.gapMs))),
		frame([{ text: "" }], 0, true),
	];
}

const OBJECTS: Record<Protocol, (c: Completion) => object> = {
	responses: (c) => responseObject(c, true),
	chat: chatObject,
	anthropic: anthropicObject,
	gemini: geminiObject,
};
const FRAMES: Record<Protocol, (c: Completion, deltas: string[]) => Frame[]> = {
	responses: responsesFrames,
	chat: chatFrames,
	anthropic: anthropicFrames,
	gemini: geminiFrames,
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function streamOf(frames: Frame[]): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	const queue = frames.values();
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			const next = queue.next();
			if (next.done) return controller.close();
			if (next.value.delayMs > 0) await sleep(next.value.delayMs);
			controller.enqueue(encoder.encode(next.value.text));
		},
	});
}

function field(value: unknown, key: string): unknown {
	return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

const messagesPrompt = (body: unknown): unknown => field(field(field(body, "messages"), "0"), "content");
const PROMPTS: Record<Protocol, (body: unknown) => unknown> = {
	responses: (body) => field(body, "input"),
	chat: messagesPrompt,
	anthropic: messagesPrompt,
	gemini: (body) => field(field(field(field(field(body, "contents"), "0"), "parts"), "0"), "text"),
};

function answer(protocol: Protocol, body: unknown, model: string, stream: boolean, b: Answering): Response {
	const input = PROMPTS[protocol](body);
	const prompt = typeof input === "string" ? input : "";
	const text = answerText(prompt, b);
	const { usage, reasoning } = usageOf(protocol, prompt, text, b);
	const c: Completion = {
		protocol,
		model,
		id: responseId(protocol, b.id),
		messageId: `msg_${hex(24)}`,
		reasoningId: reasoning > 0 ? `rs_${hex(24)}` : null,
		created: Math.floor(Date.now() / 1000),
		text,
		usage,
		gapMs: b.gapMs,
		includeUsage: field(field(body, "stream_options"), "include_usage") === true,
		includeThoughts: field(field(field(body, "generationConfig"), "thinkingConfig"), "includeThoughts") === true,
	};
	if (!stream || !b.honorStream) {
		return json(OBJECTS[protocol](c));
	}
	const deltas = split(text, b.big ? BIG_DELTA_CHARS : DELTA_CHARS);
	const frames = FRAMES[protocol](c, deltas);
	return new Response(streamOf(frames), {
		headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" },
	});
}

const CACHE_TTL_MS = 5 * 60_000;
const CACHE_ENTRIES = 1000;
// Isolate memory, not the Cache API: Cache API writes do nothing on the workers.dev host this mock is deployed to.
const promptCache = new Map<string, number>();

async function promptKey(model: string, body: unknown): Promise<string> {
	const prefix = JSON.stringify([model, field(body, "system"), field(body, "tools"), field(body, "messages")]);
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(prefix));
	return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function seenBefore(key: string): boolean {
	const now = Date.now();
	const expiry = promptCache.get(key);
	promptCache.delete(key);
	promptCache.set(key, now + CACHE_TTL_MS);
	const [oldest] = promptCache.keys();
	if (promptCache.size > CACHE_ENTRIES && oldest !== undefined) promptCache.delete(oldest);
	return expiry !== undefined && expiry > now;
}

function texts(value: unknown): string[] {
	if (typeof value === "string") return [value];
	if (Array.isArray(value)) return value.flatMap(texts);
	if (typeof value !== "object" || value === null) return [];
	const text = field(value, "text");
	return typeof text === "string" ? [text] : texts(field(value, "content"));
}

// The C1 prompt is one line, so it reports c1Input; each further line costs tokensPerLine.
function sampleInputTokens(s: ClaudeSample, body: unknown): number {
	const lines = texts([field(body, "system"), field(body, "messages")])
		.flatMap((text) => text.split("\n"))
		.filter((line) => line.trim() !== "").length;
	return s.c1Input + Math.max(0, lines - 1) * s.tokensPerLine;
}

type CacheUse = "none" | "write" | "read";

function sampleUsage(s: ClaudeSample, input: number, cache: CacheUse, output: number): object {
	if (!s.nativeUsage) return { input_tokens: input, output_tokens: output };
	const created = cache === "write" ? input : 0;
	const read = cache === "read" ? input : 0;
	return {
		input_tokens: input - created - read,
		cache_creation_input_tokens: created,
		cache_read_input_tokens: read,
		cache_creation: { ephemeral_5m_input_tokens: created, ephemeral_1h_input_tokens: 0 },
		output_tokens: output,
		service_tier: "standard",
	};
}

const THINKING = "17 * 23 = 391.";
const sign = (thinking: string) => `EqQB${btoa(thinking)}`;

function signaturesHold(body: unknown): boolean {
	const messages = field(body, "messages");
	return (Array.isArray(messages) ? messages : [])
		.flatMap((message) => {
			const blocks = field(message, "content");
			return Array.isArray(blocks) ? blocks : [];
		})
		.filter((block) => field(block, "type") === "thinking")
		.every((block) => {
			const thinking = field(block, "thinking");
			return typeof thinking === "string" && field(block, "signature") === sign(thinking);
		});
}

function anthropicError(message: string, headers: Record<string, string>): Response {
	return json({ type: "error", error: { type: "invalid_request_error", message } }, 400, headers);
}

async function claudeReply(body: unknown, model: string, stream: boolean, s: ClaudeSample): Promise<Response> {
	const locked = field(field(body, "tool_choice"), "type") === "tool" || field(field(body, "thinking"), "type") === "disabled";
	if (locked && s.lockedStatus === 400) {
		return anthropicError("This model does not support forced tool use or disabled thinking.", s.headers);
	}
	if (s.signature === "checked" && !signaturesHold(body)) return anthropicError("Invalid `signature` in `thinking` block.", s.headers);
	const input = sampleInputTokens(s, body);
	const cacheable = s.cacheFloor !== null && input >= s.cacheFloor && JSON.stringify(body).includes('"cache_control"');
	const cache: CacheUse = cacheable ? (seenBefore(await promptKey(model, body)) ? "read" : "write") : "none";
	const prompt = PROMPTS.anthropic(body);
	const text = answerText(typeof prompt === "string" ? prompt : "", ANSWER);
	const thinkingType = field(field(body, "thinking"), "type");
	const thinking = thinkingType === "adaptive" || thinkingType === "enabled"
		? [{ type: "thinking", thinking: THINKING, ...(s.signature !== "absent" && { signature: sign(THINKING) }) }]
		: [];
	const c: Completion = {
		protocol: "anthropic",
		model,
		id: `${s.idPrefix}${base64url(18)}`,
		messageId: `msg_${hex(24)}`,
		reasoningId: null,
		created: Math.floor(Date.now() / 1000),
		text,
		usage: sampleUsage(s, input, cache, Math.ceil((text.length + (thinking.length > 0 ? THINKING.length : 0)) / 2)),
		gapMs: 0,
		includeUsage: false,
		includeThoughts: false,
	};
	if (!stream) return json({ ...anthropicObject(c), content: [...thinking, { type: "text", text }] }, 200, s.headers);
	return new Response(streamOf(anthropicFrames(c, split(text, DELTA_CHARS))), {
		headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache", ...s.headers },
	});
}

function failure(b: Failing, auth: string): Response {
	const f = FAILURES[b.status] ?? FAILURES[500]!;
	// mock-echo deliberately reflects the header so e2e can prove the app redacts what relays echo back.
	const message = b.echo ? `upstream rejected request, Authorization: ${auth}` : f.message;
	return openAiError(b.status, message, f.type, f.code);
}

async function readBody(request: Request): Promise<unknown> {
	try {
		return await request.json();
	} catch {
		return undefined;
	}
}

export default {
	async fetch(request) {
		const url = new URL(request.url);
		const { pathname } = url;
		// The key belongs in a header. A request that puts it in the URL is rejected so that regression shows up in e2e.
		if (url.searchParams.has("key")) return openAiError(400, "The API key must not be sent in the URL.", "invalid_request_error", null);
		if (pathname === "/healthz") return new Response("ok");
		if (pathname === "/v1/models") {
			if (request.method !== "GET") return openAiError(405, "Method not allowed.", "invalid_request_error", null);
			const auth = request.headers.get("Authorization") ?? "";
			if (!VALID_AUTH.test(auth)) return failure({ kind: "fail", status: 401, echo: false }, auth);
			return json({ object: "list", data: [...MODELS.keys()].map((id) => ({ id, object: "model", owned_by: "mock" })) });
		}
		const found = route(url);
		if (!found) return openAiError(404, "Unknown URL.", "invalid_request_error", "unknown_url");
		const { protocol } = found;
		if (request.method !== "POST") return openAiError(405, "Method not allowed.", "invalid_request_error", null);
		const auth = AUTH[protocol](request);
		if (!VALID_AUTH.test(auth)) return failure({ kind: "fail", status: 401, echo: false }, auth);
		const body = await readBody(request);
		if (body === undefined) {
			return openAiError(400, "We could not parse the JSON body of your request.", "invalid_request_error", null);
		}
		const { model, stream } = found.fromUrl ?? { model: field(body, "model"), stream: field(body, "stream") === true };
		const behavior = typeof model === "string" ? MODELS.get(model) : undefined;
		if (typeof model !== "string" || !behavior) {
			return openAiError(404, "The model does not exist or you do not have access to it.", "invalid_request_error", "model_not_found");
		}
		if (behavior.kind === "canned") return behavior.reply();
		if (behavior.kind === "claude") {
			return protocol === "anthropic" ? claudeReply(body, model, stream, behavior) : answer(protocol, body, model, stream, ANSWER);
		}
		return behavior.kind === "fail" ? failure(behavior, auth) : answer(protocol, body, model, stream, behavior);
	},
} satisfies ExportedHandler;
