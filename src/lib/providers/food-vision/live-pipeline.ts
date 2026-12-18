import {
  boundedModelName,
  FOOD_VISION_ANALYSIS_VERSION,
} from "@/lib/domain/analysis-provenance";
import {
  foodAnalysisSchema,
  type FoodAnalysis,
} from "@/lib/domain/food-analysis";
import {
  base64ByteLength,
  extractOpenAIErrorDetails,
  logFoodVisionDiagnostic,
  logFoodVisionUsage,
  type FoodVisionDiagnostic,
  type FoodVisionFailureStage,
  type FoodVisionUsage,
} from "./diagnostics";
import { FoodVisionError } from "./errors";
import { prepareImageOneAtATime } from "./image-preparation";
import type { FoodImageInput, FoodVisionAnalyzeOptions } from "./types";

export type LiveFoodVisionProviderId = "openai" | "gemini";

export type PreparedFoodImage = Awaited<
  ReturnType<typeof prepareImageOneAtATime>
>;

export interface FoodVisionDiagnosticContext {
  model: string;
  imageMimeType: string;
  imageByteSize: number;
  foodVisionMs: number;
}

export interface HttpProviderErrorMappingOptions {
  providerLabel: string;
  status: number | undefined;
  message: string;
  cause: unknown;
  badRequestPatterns: {
    invalidKey: RegExp;
    modelUnavailable?: RegExp;
    imageRejected: RegExp;
  };
}

export interface LiveFoodVisionResponse {
  text: string;
  reportedModel: unknown;
  usage?: FoodVisionUsage["usage"];
}

export interface RunLiveFoodVisionAnalysisParams {
  provider: LiveFoodVisionProviderId;
  providerLabel: string;
  requestStage: Extract<
    FoodVisionFailureStage,
    "openai_request" | "gemini_request"
  >;
  model: string;
  abortTimeoutMs: number;
  image: FoodImageInput;
  options?: FoodVisionAnalyzeOptions;
  mapError: (error: unknown) => FoodVisionError;
  executeRequest: (params: {
    preparedImage: PreparedFoodImage;
    abortSignal: AbortSignal;
  }) => Promise<LiveFoodVisionResponse>;
}

const DEFAULT_BAD_REQUEST_MODEL_UNAVAILABLE_PATTERN =
  /(model).*(not found|not supported|unavailable|invalid|exist)|unknown model/i;

export function stripOptionalNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripOptionalNulls);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([key, nested]) =>
            nested !== null || key === "portionMin" || key === "portionMax"
        )
        .map(([key, nested]) => [key, stripOptionalNulls(nested)])
    );
  }
  return value;
}

export function buildFoodVisionDiagnostic(
  provider: LiveFoodVisionProviderId,
  error: unknown,
  stage: FoodVisionFailureStage,
  context: FoodVisionDiagnosticContext
): FoodVisionDiagnostic {
  if (error instanceof FoodVisionError && error.diagnostic) {
    return error.diagnostic;
  }

  const details = extractOpenAIErrorDetails(
    error instanceof FoodVisionError ? (error.cause ?? error) : error
  );

  return {
    stage,
    errorClass: details.errorClass,
    httpStatus: details.httpStatus,
    openaiErrorCode: provider === "openai" ? details.openaiErrorCode : null,
    ...(provider === "gemini"
      ? { providerErrorCode: details.openaiErrorCode }
      : {}),
    safeMessage: details.safeMessage,
    model: context.model,
    imageMimeType: context.imageMimeType,
    imageByteSize: context.imageByteSize,
    foodVisionMs: context.foodVisionMs,
  };
}

export function isAbortOrTimeoutDomException(error: unknown): boolean {
  return (
    error instanceof DOMException &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  );
}

export function mapHttpProviderError({
  providerLabel,
  status,
  message,
  cause,
  badRequestPatterns,
}: HttpProviderErrorMappingOptions): FoodVisionError | null {
  const normalized = message.toLowerCase();

  if (status === 401 || status === 403) {
    return new FoodVisionError(
      "invalid_key",
      `${providerLabel} authentication failed.`,
      { cause }
    );
  }
  if (status === 404) {
    return new FoodVisionError(
      "model_unavailable",
      `The configured ${providerLabel} model is unavailable.`,
      { cause }
    );
  }
  if (status === 429) {
    return new FoodVisionError(
      "rate_limited",
      `${providerLabel} rate limit reached.`,
      { cause }
    );
  }
  if (status === 408 || status === 504) {
    return new FoodVisionError(
      "network_timeout",
      `${providerLabel} request timed out.`,
      { cause }
    );
  }
  if (status === 413 || status === 415 || status === 422) {
    return new FoodVisionError(
      "image_rejected",
      `${providerLabel} rejected the image.`,
      { cause }
    );
  }
  if (status === 400 && badRequestPatterns.invalidKey.test(normalized)) {
    return new FoodVisionError(
      "invalid_key",
      `${providerLabel} authentication failed.`,
      { cause }
    );
  }
  const modelUnavailablePattern =
    badRequestPatterns.modelUnavailable ??
    DEFAULT_BAD_REQUEST_MODEL_UNAVAILABLE_PATTERN;
  if (status === 400 && modelUnavailablePattern.test(normalized)) {
    return new FoodVisionError(
      "model_unavailable",
      `The configured ${providerLabel} model is unavailable.`,
      { cause }
    );
  }
  if (status === 400 && badRequestPatterns.imageRejected.test(normalized)) {
    return new FoodVisionError(
      "image_rejected",
      `${providerLabel} rejected the image.`,
      { cause }
    );
  }
  if (typeof status === "number" && status >= 500) {
    return new FoodVisionError(
      "service_unavailable",
      `${providerLabel} is temporarily unavailable.`,
      { cause }
    );
  }

  return null;
}

export function mapFallbackProviderError(
  providerLabel: string,
  error: unknown
): FoodVisionError {
  if (isAbortOrTimeoutDomException(error)) {
    return new FoodVisionError(
      "network_timeout",
      `${providerLabel} request timed out.`,
      { cause: error }
    );
  }

  return new FoodVisionError("unknown", `${providerLabel} request failed.`, {
    cause: error instanceof Error ? error : undefined,
  });
}

export async function runLiveFoodVisionAnalysis({
  provider,
  providerLabel,
  requestStage,
  model,
  abortTimeoutMs,
  image,
  options,
  mapError,
  executeRequest,
}: RunLiveFoodVisionAnalysisParams): Promise<FoodAnalysis> {
  const startedAt = performance.now();
  const context: FoodVisionDiagnosticContext = {
    model,
    imageMimeType: image.mimeType,
    imageByteSize: base64ByteLength(image.data),
    foodVisionMs: 0,
  };
  let stage: FoodVisionFailureStage = "image_prepare";

  try {
    options?.signal?.throwIfAborted();
    const preparedImage = await prepareImageOneAtATime(image, options?.signal);
    options?.signal?.throwIfAborted();
    stage = requestStage;
    const abortSignal = AbortSignal.any([
      AbortSignal.timeout(abortTimeoutMs),
      ...(options?.signal ? [options.signal] : []),
    ]);
    const response = await executeRequest({ preparedImage, abortSignal });

    // A provider response may incur usage even if its JSON later fails validation.
    if (response.usage) {
      try {
        logFoodVisionUsage({
          requestedModel: model,
          reportedModel: response.reportedModel,
          analysisVersion: FOOD_VISION_ANALYSIS_VERSION,
          foodVisionMs: performance.now() - startedAt,
          usage: response.usage,
        });
      } catch {
        // A telemetry failure must not discard a paid analysis or trigger another call.
      }
    }

    if (!response.text.trim()) {
      stage = "empty_response";
      throw new FoodVisionError(
        "invalid_response",
        `${providerLabel} returned an empty response.`
      );
    }

    let parsed: unknown;
    try {
      stage = "parse_json";
      parsed = stripOptionalNulls(JSON.parse(response.text));
    } catch (error) {
      throw new FoodVisionError(
        "invalid_response",
        `${providerLabel} returned malformed JSON.`,
        { cause: error }
      );
    }

    stage = "validate_schema";
    const validated = foodAnalysisSchema.safeParse(parsed);
    if (!validated.success) {
      throw new FoodVisionError(
        "invalid_response",
        `${providerLabel} returned data that failed server validation.`,
        { cause: validated.error }
      );
    }

    options?.onMetadata?.({
      provider,
      requestedModel: boundedModelName(model),
      reportedModel: boundedModelName(response.reportedModel),
      modelVersion: null,
      analysisVersion: FOOD_VISION_ANALYSIS_VERSION,
      analyzedAt: new Date().toISOString(),
    });
    return validated.data;
  } catch (error) {
    const mapped = mapError(error);
    context.foodVisionMs = Math.max(
      0,
      Math.round(performance.now() - startedAt)
    );
    const diagnostic = buildFoodVisionDiagnostic(
      provider,
      error,
      stage,
      context
    );
    try {
      logFoodVisionDiagnostic(diagnostic);
    } catch {
      // Logging stays outside the analysis result.
    }
    throw new FoodVisionError(mapped.code, mapped.message, {
      cause: mapped.cause ?? (error instanceof Error ? error : undefined),
      diagnostic,
    });
  }
}
