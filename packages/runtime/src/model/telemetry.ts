import { createRequire } from "node:module";
import {
	NOOP_TELEMETRY_CONTEXT,
	type SpanAttributes,
	type SpanLink,
	type SpanOptions,
	type SpanStatus,
	type TelemetryContext,
	type TelemetrySpan,
} from "@earendil-works/pi-telemetry";
import {
	type Attributes,
	type Link,
	type Context as OtelContext,
	ROOT_CONTEXT,
	type Span,
	type SpanContext,
	SpanStatusCode,
	type Tracer,
	trace,
} from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, type SpanExporter, type SpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";

import { registerTelemetryContent, type TelemetryContentPolicy } from "./telemetry-content.js";

/**
 * pi-telemetry 的 TelemetryContext 是 Suiming 所有观测的契约；这里是它到 OpenTelemetry 的桥（ADR-0008 决定 5）。
 * 后端可替换：Langfuse 只是一个 OTLP HTTP 接收端；测试用 InMemorySpanExporter。
 * 不注册全局 provider、不依赖全局 context manager：父子关系由回调作用域显式传递。
 */

/** 带 trace 定位信息的 span；Langfuse 等后端按 traceId 定位整棵调用树。 */
export interface SuimingTelemetrySpan extends TelemetrySpan {
	readonly traceId: string;
	readonly spanId: string;
}

export interface SuimingTelemetry {
	context: TelemetryContext;
	/** 短命进程退出前有界等待导出；超时也返回，不阻塞退出。 */
	flush(timeoutMs?: number): Promise<void>;
	/** 导出已结束 span 并关闭 provider，共用一个等待上限；退出时无需先 flush。 */
	shutdown(timeoutMs?: number): Promise<void>;
}

function otelAttributes(attributes: SpanAttributes | undefined): Attributes {
	const result: Attributes = {};
	if (attributes === undefined) return result;
	for (const [name, value] of Object.entries(attributes)) {
		if (value !== undefined) result[name] = (Array.isArray(value) ? [...value] : value) as Attributes[string];
	}
	return result;
}

/** 仅传播关联维度；模型参数、正文、用量和状态属于当前 observation。 */
const correlationKeys = new Set([
	"langfuse.session.id",
	"langfuse.trace.name",
	"langfuse.trace.tags",
	"langfuse.environment",
	"langfuse.release",
	"langfuse.version",
	"langfuse.observation.metadata.entrypoint",
	"langfuse.observation.metadata.content_capture",
	"suiming.project.id",
	"suiming.session.id",
	"suiming.turn.id",
	"suiming.task.id",
]);
function spanAttributes(attributes: SpanAttributes = {}): Attributes {
	const result = otelAttributes(attributes);
	for (const key of correlationKeys) {
		if (key.startsWith("suiming.") && result[key] !== undefined)
			result[`langfuse.observation.metadata.${key.slice(8).replaceAll(".", "_")}`] = result[key];
	}
	return result;
}
function correlation(attributes: Attributes): Attributes {
	return Object.fromEntries(
		Object.entries(attributes).filter(
			([key]) =>
				correlationKeys.has(key) ||
				[...correlationKeys].some(
					(k) =>
						k.startsWith("suiming.") &&
						key === `langfuse.observation.metadata.${k.slice(8).replaceAll(".", "_")}`,
				),
		),
	);
}

function errorDetails(error: unknown): { name: string; message: string } | undefined {
	try {
		if (error instanceof Error) return { name: error.name, message: "Operation failed" };
	} catch {
		// 与 pi-telemetry 的 in-memory 实现一致：观测是被动的，读不出错误详情就不记。
	}
	return undefined;
}

// pi-telemetry 的 link 只给出上下文。只关联由这座桥产生的 span，保留原始采样标志。
const spanContexts = new WeakMap<TelemetryContext, SpanContext>();
function otelLinks(link: SpanLink): Link[] {
	const context = spanContexts.get(link.context);
	return context ? [{ context, attributes: otelAttributes(link.attributes) }] : [];
}

class OpenTelemetryContext implements TelemetryContext {
	readonly #tracer: Tracer;
	readonly #parent: OtelContext;
	readonly #inherited: Attributes;
	readonly #content: TelemetryContentPolicy;

	constructor(
		tracer: Tracer,
		parent: OtelContext = ROOT_CONTEXT,
		inherited: Attributes = {},
		content: TelemetryContentPolicy = {},
	) {
		this.#tracer = tracer;
		this.#parent = parent;
		this.#inherited = inherited;
		this.#content = content;
	}

	startSpan<T>(options: SpanOptions, callback: (span: TelemetrySpan) => T | Promise<T>): Promise<T> {
		let span: Span;
		const attributes = { ...this.#inherited, ...spanAttributes(options.attributes) };
		try {
			const links = options.links?.flatMap(otelLinks) ?? [];
			span = this.#tracer.startSpan(options.name, { attributes, links }, this.#parent);
		} catch {
			return NOOP_TELEMETRY_CONTEXT.startSpan(options, callback);
		}
		const inherited = correlation(attributes);
		const child = new OpenTelemetryContext(this.#tracer, trace.setSpan(this.#parent, span), inherited, this.#content);
		let ended = false;
		let explicitStatus = false;
		const spanContext = span.spanContext();
		const handle: SuimingTelemetrySpan = {
			traceId: spanContext.traceId,
			spanId: spanContext.spanId,
			startSpan: (childOptions, childCallback) => child.startSpan(childOptions, childCallback),
			addLink(link) {
				if (!ended) span.addLinks(otelLinks(link));
			},
			addEvent(name, attributes) {
				if (!ended) span.addEvent(name, otelAttributes(attributes));
			},
			setAttributes(attributes) {
				if (!ended) {
					const mapped = spanAttributes(attributes);
					span.setAttributes(mapped);
					Object.assign(inherited, correlation(mapped));
				}
			},
			setStatus(status: SpanStatus) {
				if (ended) return;
				explicitStatus = true;
				span.setStatus(
					status.status === "ok"
						? { code: SpanStatusCode.OK }
						: {
								code: SpanStatusCode.ERROR,
								...(status.error === undefined ? {} : { message: status.error.message }),
							},
				);
				if (status.status === "error" && status.error !== undefined) {
					span.setAttributes({ "error.type": status.error.name });
				}
			},
		};
		spanContexts.set(handle, spanContext);
		registerTelemetryContent(handle, this.#content);
		const settle = (failed: boolean, error?: unknown): void => {
			if (ended) return;
			ended = true;
			if (failed && !explicitStatus) {
				const details = errorDetails(error);
				span.setStatus({
					code: SpanStatusCode.ERROR,
					...(details === undefined ? {} : { message: details.message }),
				});
				if (details !== undefined) span.setAttributes({ "error.type": details.name });
			}
			span.end();
		};
		let result: T | Promise<T>;
		try {
			result = callback(handle);
		} catch (error) {
			settle(true, error);
			return Promise.reject(error);
		}
		return Promise.resolve(result).then(
			(value) => {
				settle(false);
				return value;
			},
			(error: unknown) => {
				settle(true, error);
				throw error;
			},
		);
	}
}

export interface TelemetryExportDiagnostic {
	reason: "timeout" | "http" | "network" | "unknown";
	statusCode?: number;
	spanCount: number;
	spanIds: string[];
	traceIds: string[];
	durationMs: number;
}

type DiagnosticListener = (code: string, details?: TelemetryExportDiagnostic) => void;

export interface CreateOpenTelemetryOptions extends TelemetryContentPolicy {
	entrypoint?: string;
	environment?: string;
	release?: string;
	spanProcessors: SpanProcessor[];
	serviceName?: string;
	tracerName?: string;
	onDiagnostic?: DiagnosticListener;
}

/** 用给定的 span processor 建一个独立的 provider；不注册为全局。 */
export function createOpenTelemetry(options: CreateOpenTelemetryOptions): SuimingTelemetry {
	const provider = new TracerProvider({
		resource: resourceFromAttributes({ "service.name": options.serviceName ?? "suiming" }),
		spanProcessors: options.spanProcessors,
	});
	const tracer = provider.getTracer(options.tracerName ?? "suiming");
	return {
		context: new OpenTelemetryContext(
			tracer,
			ROOT_CONTEXT,
			{
				"langfuse.environment": options.environment ?? "local",
				"langfuse.release": options.release ?? RUNTIME_VERSION,
				"langfuse.version": options.release ?? RUNTIME_VERSION,
				"langfuse.observation.metadata.entrypoint": options.entrypoint ?? "runtime",
				"langfuse.observation.metadata.content_capture": options.captureContent === true ? "enabled" : "disabled",
			},
			options,
		),
		flush: (timeoutMs = 5000) => bounded(() => provider.forceFlush(), timeoutMs, options.onDiagnostic),
		shutdown: (timeoutMs = 5000) => bounded(() => provider.shutdown(), timeoutMs, options.onDiagnostic),
	};
}

async function bounded(
	operation: () => Promise<void>,
	timeoutMs: number,
	onDiagnostic?: DiagnosticListener,
): Promise<void> {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<void>((resolve) => {
		timer = setTimeout(() => {
			diagnose(onDiagnostic, "telemetry_timeout");
			resolve();
		}, timeoutMs);
	});
	try {
		await Promise.race([
			Promise.resolve()
				.then(operation)
				.catch(() => diagnose(onDiagnostic, "telemetry_failed")),
			timeout,
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

function diagnose(listener: DiagnosticListener | undefined, code: string, details?: TelemetryExportDiagnostic): void {
	try {
		listener?.(code, details);
	} catch {
		/* 诊断不得影响执行 */
	}
}

const RUNTIME_VERSION = (createRequire(import.meta.url)("../../package.json") as { version: string }).version;

export interface LangfuseTelemetryOptions extends Omit<CreateOpenTelemetryOptions, "spanProcessors"> {
	onDiagnostic?: DiagnosticListener;
	baseUrl: string;
	publicKey: string;
	secretKey: string;
	serviceName?: string;
}

/** Langfuse 的 OTLP HTTP 接收端：`<baseUrl>/api/public/otel/v1/traces`，Basic auth 是 `publicKey:secretKey`。 */
export function langfuseExportOptions(options: LangfuseTelemetryOptions): {
	url: string;
	headers: Record<string, string>;
} {
	const base = options.baseUrl.trim().replace(/\/+$/u, "");
	return {
		url: `${base}/api/public/otel/v1/traces`,
		headers: {
			"x-langfuse-ingestion-version": "4",
			Authorization: `Basic ${Buffer.from(`${options.publicKey}:${options.secretKey}`, "utf8").toString("base64")}`,
		},
	};
}

export function createLangfuseTelemetry(options: LangfuseTelemetryOptions): SuimingTelemetry {
	// 沿用 OTLP 的导出超时与重试；进程退出的等待上限由 bounded 单独约束。
	const target = new OTLPTraceExporter(langfuseExportOptions(options));
	const onDiagnostic: DiagnosticListener =
		options.onDiagnostic ??
		((code, details) => console.error(`[Suiming telemetry] ${code}${details ? ` ${JSON.stringify(details)}` : ""}`));
	let failed = false;
	const exporter: SpanExporter = {
		export(spans, done) {
			const started = performance.now();
			target.export(spans, (result) => {
				if (result.code !== 0) {
					const error = result.error as (Error & { code?: unknown }) | undefined;
					const statusCode = typeof error?.code === "number" ? error.code : undefined;
					diagnose(onDiagnostic, "langfuse_export_failed", {
						reason: /timed? ?out|timeout/iu.test(error?.message ?? "")
							? "timeout"
							: statusCode !== undefined
								? "http"
								: typeof error?.code === "string"
									? "network"
									: "unknown",
						...(statusCode !== undefined ? { statusCode } : {}),
						spanCount: spans.length,
						spanIds: spans.map((span) => span.spanContext().spanId),
						traceIds: [...new Set(spans.map((span) => span.spanContext().traceId))],
						durationMs: Math.round(performance.now() - started),
					});
				}
				if (result.code === 0 && failed) diagnose(onDiagnostic, "langfuse_export_recovered");
				failed = result.code !== 0;
				done(result);
			});
		},
		shutdown: () => target.shutdown(),
	};
	return createOpenTelemetry({
		...options,
		spanProcessors: [new BatchSpanProcessor({ exporter })],
		onDiagnostic,
		...(options.serviceName === undefined ? {} : { serviceName: options.serviceName }),
	});
}

/** 没有后端时的 telemetry：NOOP context，flush / shutdown 立即返回。 */
export const NOOP_TELEMETRY: SuimingTelemetry = Object.freeze({
	context: NOOP_TELEMETRY_CONTEXT,
	flush: async () => undefined,
	shutdown: async () => undefined,
});

const LANGFUSE_DEFAULT_BASE_URL = "https://cloud.langfuse.com";

/**
 * 从环境决定观测后端：配置了 LANGFUSE_PUBLIC_KEY 与 LANGFUSE_SECRET_KEY 就发到 Langfuse
 * （LANGFUSE_BASE_URL 缺省为 Langfuse Cloud），否则 NOOP。观测不是模型调用的前置条件。
 */
export function telemetryFromEnvironment(
	environment: Readonly<Record<string, string | undefined>>,
	source: { entrypoint?: string; release?: string } = {},
): SuimingTelemetry {
	const publicKey = environment.LANGFUSE_PUBLIC_KEY?.trim();
	const secretKey = environment.LANGFUSE_SECRET_KEY?.trim();
	if (publicKey === undefined || publicKey.length === 0 || secretKey === undefined || secretKey.length === 0) {
		if (publicKey || secretKey) console.error("[Suiming telemetry] langfuse_credentials_incomplete");
		return NOOP_TELEMETRY;
	}
	const baseUrl = environment.LANGFUSE_BASE_URL?.trim() || LANGFUSE_DEFAULT_BASE_URL;
	// 地址写错（比如带着引号）只关掉观测：导出器构造时会抛错，原来整轮 session send 跟着报 internal_error。
	if (!/^https?:$/u.test(URL.parse(baseUrl)?.protocol ?? "")) {
		console.error("[Suiming telemetry] langfuse_base_url_invalid");
		return NOOP_TELEMETRY;
	}
	if (environment.SUIMING_TELEMETRY_CONTENT && !["true", "false"].includes(environment.SUIMING_TELEMETRY_CONTENT))
		console.error("[Suiming telemetry] telemetry_content_invalid_disabled");
	console.error(
		`[Suiming telemetry] langfuse_enabled content=${environment.SUIMING_TELEMETRY_CONTENT === "true" ? "on" : "off"}`,
	);
	return createLangfuseTelemetry({
		...source,
		environment: environment.SUIMING_TELEMETRY_ENVIRONMENT?.trim() || "local",
		release: environment.SUIMING_TELEMETRY_RELEASE?.trim() || source.release || RUNTIME_VERSION,
		captureContent: environment.SUIMING_TELEMETRY_CONTENT === "true",
		redactValues: Object.entries(environment)
			.filter(([key]) => /KEY|TOKEN|SECRET|PASSWORD/iu.test(key))
			.flatMap(([, value]) => (value ? [value] : [])),
		baseUrl,
		publicKey,
		secretKey,
	});
}
