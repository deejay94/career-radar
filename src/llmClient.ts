import { safeFetch, type SafeFetchOptions } from "./http.js";

export type LlmUsage = {
  promptTokens: number | null;
  completionTokens: number | null;
  estimatedCostUsd: number;
};

export class LlmResponseError extends Error {
  readonly usage: LlmUsage;

  constructor(message: string, usage: LlmUsage) {
    super(message);
    this.name = "LlmResponseError";
    this.usage = usage;
  }
}

export type LlmClient = {
  provider: string;
  model: string;
  completeJson: (input: {
    system: string;
    user: string;
    schemaName?: string;
    schema?: Record<string, unknown>;
  }) => Promise<{ text: string; usage: LlmUsage }>;
};

export type LlmConfig = {
  provider: string;
  model: string;
  apiKey: string;
  baseUrl: string;
  inputCostPerMillion: number;
  outputCostPerMillion: number;
};

export function loadLlmConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig | null {
  const apiKey =
    env.LLM_API_KEY?.trim() ||
    env.OPENAI_API_KEY?.trim() ||
    env.XAI_API_KEY?.trim() ||
    env.OPENROUTER_API_KEY?.trim() ||
    "";
  if (!apiKey) {
    return null;
  }
  const provider = (env.LLM_PROVIDER ?? (env.XAI_API_KEY ? "xai" : env.OPENROUTER_API_KEY ? "openrouter" : "openai")).trim();
  const defaultBase =
    provider === "xai"
      ? "https://api.x.ai/v1"
      : provider === "openrouter"
        ? "https://openrouter.ai/api/v1"
        : "https://api.openai.com/v1";
  return {
    provider,
    model: env.LLM_MODEL?.trim() || (provider === "xai" ? "grok-4" : "gpt-6-luna"),
    apiKey,
    baseUrl: (env.LLM_BASE_URL?.trim() || defaultBase).replace(/\/$/, ""),
    inputCostPerMillion: Number(env.LLM_INPUT_COST_PER_MILLION ?? (provider === "openai" ? "0.10" : "0.40")),
    outputCostPerMillion: Number(env.LLM_OUTPUT_COST_PER_MILLION ?? (provider === "openai" ? "0.50" : "1.60")),
  };
}

export function createLlmClient(config: LlmConfig, options: SafeFetchOptions = {}): LlmClient {
  return {
    provider: config.provider,
    model: config.model,
    async completeJson({ system, user, schemaName, schema }) {
      const response = await safeFetch(`${config.baseUrl}/chat/completions`, {
        ...options,
        timeoutMs: options.timeoutMs ?? 90_000,
        headers: {
          authorization: `Bearer ${config.apiKey}`,
          "content-type": "application/json",
        },
        fetchImpl: async (url, init) => {
          const fetchImpl = options.fetchImpl ?? fetch;
          const body: Record<string, unknown> = {
            model: config.model,
            response_format: schema
              ? {
                  type: "json_schema",
                  json_schema: {
                    name: schemaName ?? "structured_output",
                    strict: true,
                    schema,
                  },
                }
              : { type: "json_object" },
            messages: [
              { role: "system", content: system },
              { role: "user", content: user },
            ],
          };
          if (/^gpt-6/i.test(config.model)) {
            body.reasoning_effort = "none";
          } else {
            body.temperature = 0;
          }
          return fetchImpl(url, {
            ...init,
            method: "POST",
            body: JSON.stringify(body),
          });
        },
      });
      let payload: {
        choices?: Array<{ message?: { content?: string } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      };
      try {
        payload = JSON.parse(response.body) as typeof payload;
      } catch {
        throw new LlmResponseError("Model returned an unreadable evaluation.", {
          promptTokens: null,
          completionTokens: null,
          estimatedCostUsd: 0,
        });
      }
      const promptTokens = payload.usage?.prompt_tokens ?? null;
      const completionTokens = payload.usage?.completion_tokens ?? null;
      const usage = {
        promptTokens,
        completionTokens,
        estimatedCostUsd: estimateCost(promptTokens, completionTokens, config),
      };
      const text = payload.choices?.[0]?.message?.content?.trim() ?? "";
      if (!text) {
        throw new LlmResponseError("Model returned an empty evaluation.", usage);
      }
      return { text, usage };
    },
  };
}

export function estimateCost(
  promptTokens: number | null,
  completionTokens: number | null,
  config: Pick<LlmConfig, "inputCostPerMillion" | "outputCostPerMillion">,
): number {
  const input = ((promptTokens ?? 0) / 1_000_000) * config.inputCostPerMillion;
  const output = ((completionTokens ?? 0) / 1_000_000) * config.outputCostPerMillion;
  return Number((input + output).toFixed(6));
}
