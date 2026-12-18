import OpenAI, {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
} from "openai";
import {
  foodAnalysisJsonSchema,
  type FoodAnalysis,
} from "@/lib/domain/food-analysis";
import type { OpenAIServerConfig } from "@/lib/server/env";
import { FoodVisionError } from "./errors";
import {
  isAbortOrTimeoutDomException,
  mapFallbackProviderError,
  mapHttpProviderError,
  runLiveFoodVisionAnalysis,
} from "./live-pipeline";
import {
  FOOD_VISION_SYSTEM_INSTRUCTION,
  FOOD_VISION_USER_PROMPT,
} from "./prompt";
import type {
  FoodImageInput,
  FoodVisionAnalyzeOptions,
  FoodVisionProvider,
} from "./types";

import { OPENAI_HTTP_TIMEOUT_MS, OPENAI_ABORT_TIMEOUT_MS } from "./timeout";
export { OPENAI_HTTP_TIMEOUT_MS, OPENAI_ABORT_TIMEOUT_MS } from "./timeout";

const OPENAI_BAD_REQUEST_PATTERNS = {
  invalidKey:
    /(api[_ -]?key|credential|authentication|unauthorized|permission)/i,
  imageRejected:
    /(image|image_url|mime|media|unsupported file|content type|file format)/i,
};

function mapOpenAIError(error: unknown): FoodVisionError {
  if (error instanceof FoodVisionError) return error;

  if (
    error instanceof APIConnectionTimeoutError ||
    error instanceof APIUserAbortError ||
    isAbortOrTimeoutDomException(error)
  ) {
    return new FoodVisionError("network_timeout", "OpenAI request timed out.", {
      cause: error,
    });
  }

  if (error instanceof APIError) {
    const mapped = mapHttpProviderError({
      providerLabel: "OpenAI",
      status: error.status,
      message: error.message,
      cause: error,
      badRequestPatterns: OPENAI_BAD_REQUEST_PATTERNS,
    });
    if (mapped) return mapped;
  }

  if (error instanceof APIConnectionError) {
    return new FoodVisionError(
      "service_unavailable",
      "OpenAI is temporarily unavailable.",
      { cause: error }
    );
  }

  return mapFallbackProviderError("OpenAI", error);
}

export class OpenAIFoodVisionProvider implements FoodVisionProvider {
  readonly id = "openai";
  readonly mode = "live" as const;
  private readonly client: OpenAI;

  constructor(private readonly config: OpenAIServerConfig) {
    this.client = new OpenAI({ apiKey: config.apiKey });
  }

  async analyzeImage(
    image: FoodImageInput,
    options?: FoodVisionAnalyzeOptions
  ): Promise<FoodAnalysis> {
    return runLiveFoodVisionAnalysis({
      provider: "openai",
      providerLabel: "OpenAI",
      requestStage: "openai_request",
      model: this.config.model,
      abortTimeoutMs: OPENAI_ABORT_TIMEOUT_MS,
      image,
      options,
      mapError: mapOpenAIError,
      executeRequest: async ({ preparedImage, abortSignal }) => {
        const response = await this.client.responses.create(
          {
            model: this.config.model,
            instructions: FOOD_VISION_SYSTEM_INSTRUCTION,
            input: [
              {
                role: "user",
                content: [
                  { type: "input_text", text: FOOD_VISION_USER_PROMPT },
                  {
                    type: "input_image",
                    image_url: `data:${preparedImage.mimeType};base64,${preparedImage.data}`,
                    detail: "auto",
                  },
                ],
              },
            ],
            text: {
              format: {
                type: "json_schema",
                name: "food_analysis",
                strict: true,
                schema: foodAnalysisJsonSchema,
              },
            },
            max_output_tokens: 4_000,
            store: false,
          },
          {
            maxRetries: 0,
            timeout: OPENAI_HTTP_TIMEOUT_MS,
            signal: abortSignal,
          }
        );

        return {
          text: response.output_text ?? "",
          reportedModel: response.model,
          usage: response.usage,
        };
      },
    });
  }
}
