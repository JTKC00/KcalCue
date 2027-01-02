import { ApiError, GoogleGenAI, ThinkingLevel } from "@google/genai";
import {
  foodAnalysisJsonSchema,
  type FoodAnalysis,
} from "@/lib/domain/food-analysis";
import type { GeminiServerConfig } from "@/lib/server/env";
import { FoodVisionError } from "./errors";
import {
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
import { OPENAI_ABORT_TIMEOUT_MS, OPENAI_HTTP_TIMEOUT_MS } from "./timeout";

export const GEMINI_HTTP_TIMEOUT_MS = OPENAI_HTTP_TIMEOUT_MS;
export const GEMINI_ABORT_TIMEOUT_MS = OPENAI_ABORT_TIMEOUT_MS;
// Medium thinking shares this ceiling with the visible JSON. A small cap can
// stop the response before the schema is finished.
export const GEMINI_MAX_OUTPUT_TOKENS = 32_768;

const GEMINI_SCHEMA_LIMITS = `
Keep every list inside the application schema: at most 12 foods, and at most 12 strings in each list. Short strings are at most 180 characters, display names at most 80, and normalized names at most 100. portionMin and portionMax are both null or both positive numbers no greater than 5000.
`.trim();

const GEMINI_BAD_REQUEST_PATTERNS = {
  invalidKey:
    /(api[_ -]?key|credential|authentication|unauthenticated|permission)/i,
  imageRejected:
    /(image|mime|media|inline.?data|unsupported file|content type|file format)/i,
};

function mapGeminiError(error: unknown): FoodVisionError {
  if (error instanceof FoodVisionError) return error;

  if (error instanceof ApiError) {
    const mapped = mapHttpProviderError({
      providerLabel: "Gemini",
      status: error.status,
      message: error.message,
      cause: error,
      badRequestPatterns: GEMINI_BAD_REQUEST_PATTERNS,
    });
    if (mapped) return mapped;
  }

  return mapFallbackProviderError("Gemini", error);
}

export class GeminiFoodVisionProvider implements FoodVisionProvider {
  readonly id = "gemini";
  readonly mode = "live" as const;
  private readonly client: GoogleGenAI;

  constructor(private readonly config: GeminiServerConfig) {
    this.client = new GoogleGenAI({
      apiKey: config.apiKey,
      httpOptions: {
        timeout: GEMINI_HTTP_TIMEOUT_MS,
        retryOptions: { attempts: 1 },
      },
    });
  }

  async analyzeImage(
    image: FoodImageInput,
    options?: FoodVisionAnalyzeOptions
  ): Promise<FoodAnalysis> {
    return runLiveFoodVisionAnalysis({
      provider: "gemini",
      providerLabel: "Gemini",
      requestStage: "gemini_request",
      model: this.config.model,
      abortTimeoutMs: GEMINI_ABORT_TIMEOUT_MS,
      image,
      options,
      mapError: mapGeminiError,
      executeRequest: async ({ preparedImage, abortSignal }) => {
        const response = await this.client.models.generateContent({
          model: this.config.model,
          contents: [
            { text: FOOD_VISION_USER_PROMPT },
            {
              inlineData: {
                mimeType: preparedImage.mimeType,
                data: preparedImage.data,
              },
            },
          ],
          config: {
            systemInstruction: `${FOOD_VISION_SYSTEM_INSTRUCTION}\n\n${GEMINI_SCHEMA_LIMITS}`,
            responseMimeType: "application/json",
            responseJsonSchema: foodAnalysisJsonSchema,
            maxOutputTokens: GEMINI_MAX_OUTPUT_TOKENS,
            thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM },
            abortSignal,
            httpOptions: {
              timeout: GEMINI_HTTP_TIMEOUT_MS,
              retryOptions: { attempts: 1 },
            },
          },
        });

        // Candidate tokens are the visible JSON. Thought tokens stay inside the
        // provider total and are not relabelled as OpenAI-equivalent output.
        return {
          text: response.text ?? "",
          reportedModel: response.modelVersion,
          usage: response.usageMetadata
            ? {
                input_tokens: response.usageMetadata.promptTokenCount,
                output_tokens: response.usageMetadata.candidatesTokenCount,
                total_tokens: response.usageMetadata.totalTokenCount,
              }
            : undefined,
        };
      },
    });
  }
}
