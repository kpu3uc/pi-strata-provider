import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantMessageEventStream, ProviderStreams } from "@earendil-works/pi-ai";
import { normalizeConfig } from "../src/config.ts";
import { createStrataProvider } from "../src/provider.ts";

const model = { id: "m", name: "m", provider: "strata", api: "openai-completions", baseUrl: "http://127.0.0.1:8080/v1", input: ["text"], reasoning: false, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 131072, maxTokens: 16384 } as any;

// A stand-in for the OpenAI Completions implementation: it builds a payload, hands it to onPayload and sends
// whatever comes back (keeping its own params when the callback returns undefined) - exactly what pi-ai does.
function recordingStreams(): { streams: ProviderStreams; sent: () => Promise<Record<string, unknown>> } {
  let sentPayload: Promise<Record<string, unknown>> = Promise.resolve({});
  const send = async (options: any): Promise<Record<string, unknown>> => {
    const payload: Record<string, unknown> = { model: model.id, messages: [{ role: "user", content: "hi" }] };
    const returned = options?.onPayload ? await options.onPayload(payload, model) : undefined;
    return returned === undefined ? payload : (returned as Record<string, unknown>);
  };
  const run = (options: unknown) => {
    sentPayload = send(options);
    return {} as AssistantMessageEventStream;
  };
  const streams = {
    stream: (_model: unknown, _context: unknown, options: unknown) => run(options),
    streamSimple: (_model: unknown, _context: unknown, options: unknown) => run(options),
  } as unknown as ProviderStreams;
  return { streams, sent: () => sentPayload };
}

test("asks Strata for prompt progress on both streaming paths", async () => {
  for (const path of ["stream", "streamSimple"] as const) {
    const { streams, sent } = recordingStreams();
    const { provider } = createStrataProvider(normalizeConfig({ prefillProgress: true }), { streams });
    provider[path]!(model, {} as any, {} as any);
    assert.equal((await sent()).return_progress, true, `${path} must request progress frames`);
  }
});

test("leaves the payload alone when the option is off", async () => {
  const { streams, sent } = recordingStreams();
  const { provider } = createStrataProvider(normalizeConfig({ prefillProgress: false }), { streams });
  provider.stream!(model, {} as any, {} as any);
  assert.equal((await sent()).return_progress, undefined);
});

test("an extension's own onPayload sees the flagged payload and still wins", async () => {
  const { streams, sent } = recordingStreams();
  const { provider } = createStrataProvider(normalizeConfig({}), { streams });
  let sawFlag: unknown;
  provider.stream!(model, {} as any, {
    onPayload: (payload: any) => { sawFlag = payload.return_progress; return { ...payload, extra: "kept" }; },
  } as any);
  const payload = await sent();
  assert.equal(sawFlag, true, "the flag is applied before handing the payload to the caller");
  assert.equal(payload.extra, "kept", "the caller's replacement is what gets sent");
  assert.equal(payload.return_progress, true);
});
