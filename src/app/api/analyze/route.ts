import { NextResponse } from "next/server";
import { createHash } from "node:crypto";
import type { AnalysisProvenanceMetadata } from "@/lib/domain/analysis-provenance";
import { preparePhotoMilkAnalysis } from "@/lib/domain/photo-milk-analysis";
import { runMilkServingRuntimeShadow } from "@/lib/domain/milk-serving-runtime-shadow";
import {
  QA_SUSPECTED_MILK_FIELD,
  qaSuspectedMilkAnalysis,
  qaSuspectedMilkFixtureEnabled,
  qaSuspectedMilkRequested,
} from "@/lib/domain/qa-suspected-milk";
import { DemoFoodVisionProvider } from "@/lib/providers/food-vision/demo";
import {
  extractOpenAIErrorDetails,
  logFoodVisionDiagnostic,
} from "@/lib/providers/food-vision/diagnostics";
import { FoodVisionError } from "@/lib/providers/food-vision/errors";
import { createFoodVisionProvider } from "@/lib/providers/food-vision/factory";
import { detectSupportedImageMimeType } from "@/lib/providers/food-vision/types";
import { getOpenAIServerConfig } from "@/lib/server/env";
import {
  ANALYZE_RATE_LIMIT,
  clientIpFromHeaders,
  consumeRateLimit,
  rateLimitedJsonResponse,
} from "@/lib/server/rate-limit";
import { elapsedMs, logSafeTiming } from "@/lib/server/timing";
import { authenticated, apiError } from "@/lib/server/auth";
import { acquireLiveAnalysis } from "@/lib/server/live-analysis-admission";
import {
  acquireAuthenticatedBody,
  acquirePublicBody,
} from "@/lib/server/public-body-admission";
import { reserveDailyLiveAnalysis } from "@/lib/server/durable-analysis-quota";
import {
  readBoundedRequestBody,
  RequestBodyTimeoutError,
  RequestBodyTooLargeError,
  UNAUTHENTICATED_BODY_IDLE_TIMEOUT_MS,
  UNAUTHENTICATED_BODY_TIMEOUT_MS,
} from "@/lib/server/request-body";

export const runtime = "nodejs";

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_MULTIPART_BYTES = MAX_IMAGE_BYTES + 512 * 1024;

const publicErrorStatus: Record<string, number> = {
  invalid_key: 503,
  model_unavailable: 503,
  network_timeout: 504,
  rate_limited: 429,
  service_unavailable: 503,
  invalid_response: 502,
  image_rejected: 422,
  unknown: 500,
};

function errorResponse(code: string, status: number) {
  return NextResponse.json({ error: { code } }, { status });
}

function rateLimitedResponse(retryAfterSeconds?: number) {
  const limited = rateLimitedJsonResponse(retryAfterSeconds);
  return NextResponse.json(limited.body, {
    status: limited.status,
    headers: limited.headers,
  });
}

function allowPreAdmissionReject(ip: string, userId: string): boolean {
  return (
    ip !== "unknown" ||
    consumeRateLimit(`analyze:uid-reject:${userId}`, ANALYZE_RATE_LIMIT).allowed
  );
}

export async function POST(request: Request) {
  let imageMimeType = "unknown";
  let imageByteSize = 0;
  const startedAt = performance.now();
  let visionStartedAt: number | null = null;
  let visionMode: string | undefined;
  let analysisProvenance: AnalysisProvenanceMetadata | null = null;
  const onMetadata = (metadata: AnalysisProvenanceMetadata) => {
    analysisProvenance = metadata;
  };

  try {
    const ip = clientIpFromHeaders(request.headers);
    if (
      ip !== "unknown" &&
      !consumeRateLimit(`analyze:ip:${ip}`, ANALYZE_RATE_LIMIT).allowed
    ) {
      return rateLimitedResponse();
    }

    const hasBearer = Boolean(
      request.headers.get("authorization")?.startsWith("Bearer ")
    );
    let preAuthAccount: Awaited<ReturnType<typeof authenticated>> | null = null;
    let preAuthError: unknown = null;
    let anonymousRateLimitConsumed = false;

    if (hasBearer) {
      try {
        preAuthAccount = await authenticated(request);
      } catch (error) {
        preAuthError = error;
      }
    }

    if (!preAuthAccount && ip === "unknown") {
      if (!consumeRateLimit("analyze:anonymous", ANALYZE_RATE_LIMIT).allowed) {
        return rateLimitedResponse();
      }
      anonymousRateLimitConsumed = true;
    }

    const bodyAdmission = preAuthAccount
      ? acquireAuthenticatedBody()
      : acquirePublicBody("analyze");
    if (!bodyAdmission.release) {
      return rateLimitedResponse(bodyAdmission.retryAfterSeconds);
    }

    let formData: FormData;
    try {
      const bytes = preAuthAccount
        ? await readBoundedRequestBody(request, MAX_MULTIPART_BYTES)
        : await readBoundedRequestBody(request, MAX_MULTIPART_BYTES, {
            timeoutMs: UNAUTHENTICATED_BODY_TIMEOUT_MS,
            idleTimeoutMs: UNAUTHENTICATED_BODY_IDLE_TIMEOUT_MS,
          });
      formData = await new Response(bytes, {
        headers: request.headers,
      }).formData();
    } catch (error) {
      if (preAuthAccount) {
        if (!allowPreAdmissionReject(ip, preAuthAccount.user.id)) {
          return rateLimitedResponse();
        }
      } else if (
        ip === "unknown" &&
        !anonymousRateLimitConsumed &&
        !consumeRateLimit("analyze:anonymous", ANALYZE_RATE_LIMIT).allowed
      ) {
        return rateLimitedResponse();
      }
      return error instanceof RequestBodyTooLargeError
        ? errorResponse("file_too_large", 413)
        : error instanceof RequestBodyTimeoutError
          ? errorResponse("network_timeout", 408)
          : errorResponse("invalid_file", 400);
    } finally {
      bodyAdmission.release();
    }
    const forceDemo = formData.get("mode") === "demo";
    const provider = forceDemo
      ? new DemoFoodVisionProvider()
      : createFoodVisionProvider();
    visionMode = provider.mode;

    if (provider.mode === "demo") {
      if (ip === "unknown") {
        if (preAuthAccount) {
          if (
            !consumeRateLimit(
              `analyze:uid:${preAuthAccount.user.id}`,
              ANALYZE_RATE_LIMIT
            ).allowed
          ) {
            return rateLimitedResponse();
          }
        } else if (
          !anonymousRateLimitConsumed &&
          !consumeRateLimit("analyze:anonymous", ANALYZE_RATE_LIMIT).allowed
        ) {
          return rateLimitedResponse();
        }
      }
      visionStartedAt = performance.now();
      const analysis = preparePhotoMilkAnalysis(
        await provider.analyzeImage(
          {
            data: "",
            mimeType: "image/jpeg",
          },
          { signal: request.signal, onMetadata }
        )
      );
      return NextResponse.json({
        analysis,
        analysisProvenance,
        mode: provider.mode,
      });
    }

    let userId: string;
    let userEmail: string | undefined;
    let userDb: Awaited<ReturnType<typeof authenticated>>["db"];
    if (preAuthAccount) {
      userId = preAuthAccount.user.id;
      userEmail =
        "email" in preAuthAccount.user &&
        typeof preAuthAccount.user.email === "string"
          ? preAuthAccount.user.email
          : undefined;
      userDb = preAuthAccount.db;
    } else if (preAuthError !== null) {
      return apiError(preAuthError);
    } else {
      try {
        const { user, db } = await authenticated(request);
        userId = user.id;
        userEmail =
          "email" in user && typeof user.email === "string"
            ? user.email
            : undefined;
        userDb = db;
      } catch (error) {
        if (
          ip === "unknown" &&
          !anonymousRateLimitConsumed &&
          !consumeRateLimit("analyze:anonymous", ANALYZE_RATE_LIMIT).allowed
        ) {
          return rateLimitedResponse();
        }
        return apiError(error);
      }
    }
    if (process.env.KCALCUE_ANALYSIS_ENABLED === "false") {
      if (!allowPreAdmissionReject(ip, userId)) return rateLimitedResponse();
      return errorResponse("analysis_paused", 503);
    }

    const image = formData.get("image");
    if (!(image instanceof File) || image.size === 0) {
      if (!allowPreAdmissionReject(ip, userId)) return rateLimitedResponse();
      return errorResponse("missing_image", 400);
    }
    if (image.size > MAX_IMAGE_BYTES) {
      if (!allowPreAdmissionReject(ip, userId)) return rateLimitedResponse();
      return errorResponse("file_too_large", 413);
    }

    const bytes = Buffer.from(await image.arrayBuffer());
    const detectedMimeType = detectSupportedImageMimeType(bytes);
    if (!detectedMimeType) {
      if (!allowPreAdmissionReject(ip, userId)) return rateLimitedResponse();
      return errorResponse("invalid_file", 415);
    }

    imageMimeType = detectedMimeType;
    imageByteSize = bytes.byteLength;
    if (
      qaSuspectedMilkFixtureEnabled() &&
      qaSuspectedMilkRequested(formData.get(QA_SUSPECTED_MILK_FIELD))
    ) {
      return NextResponse.json({
        analysis: preparePhotoMilkAnalysis(qaSuspectedMilkAnalysis),
        analysisProvenance: null,
        mode: "live" as const,
      });
    }
    const attemptId = formData.get("attemptId");
    if (
      attemptId !== null &&
      (typeof attemptId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          attemptId
        ))
    ) {
      if (!allowPreAdmissionReject(ip, userId)) return rateLimitedResponse();
      return errorResponse("invalid_request", 400);
    }
    const attempt =
      attemptId === null
        ? undefined
        : {
            id: attemptId.toLowerCase(),
            // Salt the fingerprint by verified account so it cannot correlate photos
            // across users; neither the photo nor AI output enters quota storage.
            imageDigest: createHash("sha256")
              .update(userId)
              .update("\0")
              .update(bytes)
              .digest("hex"),
          };
    const release = acquireLiveAnalysis(userId);
    if (!release) {
      return rateLimitedResponse();
    }

    try {
      let admission;
      try {
        admission = await reserveDailyLiveAnalysis(
          userDb,
          userId,
          undefined,
          undefined,
          attempt
        );
      } catch (error) {
        // If quota storage is unavailable, do not invoke a paid provider.
        console.error("[kcalcue:analysis-quota]", {
          errorClass: error instanceof Error ? error.name : "unknown",
        });
        return errorResponse("service_unavailable", 503);
      }
      if (admission.duplicate)
        return errorResponse(
          admission.duplicate === "same"
            ? "analysis_outcome_unknown"
            : "invalid_request",
          admission.duplicate === "same" ? 409 : 400
        );
      if (!admission.allowed) {
        const limited = rateLimitedJsonResponse(admission.retryAfterSeconds);
        return NextResponse.json(limited.body, {
          status: limited.status,
          headers: limited.headers,
        });
      }
      visionStartedAt = performance.now();
      const rawAnalysis = await provider.analyzeImage(
        {
          data: bytes.toString("base64"),
          mimeType: detectedMimeType,
        },
        { signal: request.signal, onMetadata }
      );
      const analysis = preparePhotoMilkAnalysis(rawAnalysis);
      try {
        runMilkServingRuntimeShadow({
          rawAnalysis,
          mode: provider.mode,
          userId,
          userEmail,
        });
      } catch {
        // Non-authoritative shadow execution must never affect the live response.
      }
      return NextResponse.json({
        analysis,
        analysisProvenance,
        mode: provider.mode,
      });
    } finally {
      release();
    }
  } catch (error) {
    if (error instanceof FoodVisionError) {
      if (!error.diagnostic) {
        const details = extractOpenAIErrorDetails(error.cause ?? error);
        logFoodVisionDiagnostic({
          stage: "unknown",
          errorClass: details.errorClass,
          httpStatus: details.httpStatus,
          openaiErrorCode: details.openaiErrorCode,
          safeMessage: details.safeMessage,
          model: getOpenAIServerConfig()?.model ?? "unset",
          imageMimeType,
          imageByteSize,
        });
      }
      return errorResponse(error.code, publicErrorStatus[error.code] ?? 500);
    }

    const details = extractOpenAIErrorDetails(error);
    logFoodVisionDiagnostic({
      stage: "unknown",
      errorClass: details.errorClass,
      httpStatus: details.httpStatus,
      openaiErrorCode: details.openaiErrorCode,
      safeMessage: details.safeMessage,
      model: getOpenAIServerConfig()?.model ?? "unset",
      imageMimeType,
      imageByteSize,
    });
    return errorResponse("unknown", 500);
  } finally {
    if (visionStartedAt !== null && visionMode) {
      logSafeTiming({
        operation: "food-vision",
        mode: visionMode,
        imageMimeType,
        imageByteSize,
        foodVisionMs: elapsedMs(visionStartedAt),
        totalMs: elapsedMs(startedAt),
      });
    }
  }
}
