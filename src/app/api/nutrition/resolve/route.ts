import { NextResponse } from "next/server";
import { authenticated, apiError } from "@/lib/server/auth";
import {
  displayMatchesScaledPortion,
  effectiveFoodEstimate,
  foodEstimateSchema,
  isPortionAnchorConsistentWithDisplay,
  isValidPortionAnchor,
  portionAnchorSchema,
} from "@/lib/domain/food-analysis";
import {
  blocksUsdaLiveLookup,
  isCompositeIdentity,
  type MealPlantMilkContext,
} from "@/lib/nutrition/canonical";
import { resolveFromCatalogIndex } from "@/lib/nutrition/catalog-entry";
import { needsServerCatalogCheck } from "@/lib/nutrition/client";
import { LocalNutritionProvider } from "@/lib/nutrition/local-provider";
import {
  getNutritionCatalogDb,
  loadFirestoreNutritionCatalogIndex,
} from "@/lib/firebase/nutrition-catalog";
import {
  supportsUsdaPortionUnit,
  UsdaNutritionClient,
  UsdaNutritionError,
} from "@/lib/nutrition/usda";
import { getNutritionApiKey } from "@/lib/server/env";
import { reserveHourlyUsdaCall } from "@/lib/server/durable-nutrition-quota";
import { acquirePublicBody } from "@/lib/server/public-body-admission";
import {
  NUTRITION_RATE_LIMIT,
  clientIpFromHeaders,
  consumeRateLimit,
  rateLimitedJsonResponse,
} from "@/lib/server/rate-limit";
import type { NutritionMatch } from "@/lib/nutrition/types";
import { elapsedMs, logSafeTiming } from "@/lib/server/timing";
import {
  readBoundedRequestBody,
  RequestBodyTimeoutError,
  RequestBodyTooLargeError,
} from "@/lib/server/request-body";
import { z } from "zod";

export const runtime = "nodejs";

const mealContextSchema = z
  .object({
    visibleEvidence: z
      .array(z.string().trim().min(1).max(180))
      .max(12)
      .optional(),
    uncertaintyText: z
      .array(z.string().trim().min(1).max(180))
      .max(36)
      .optional(),
    mealNote: z.string().max(2000).nullable().optional(),
  })
  .strict();
const resolveFoodSchema = foodEstimateSchema
  .safeExtend({
    portionAnchor: portionAnchorSchema.optional(),
    entrySource: z.enum(["photo", "manual"]).optional(),
    userMilkTypeChoice: z
      .enum(["whole", "low-fat", "oat", "soy", "other"])
      .optional(),
    otherMilkNotice: z.string().trim().min(1).max(180).optional(),
  })
  .refine((food) => isPortionAnchorConsistentWithDisplay(food), {
    message: "portionAnchor must be consistent with displayed portions",
    path: ["portionAnchor"],
  });
const requestSchema = z.object({
  foods: z.array(resolveFoodSchema).max(12),
  mealContext: mealContextSchema.optional(),
});

function crossUnitAnchorVerifiedByProfile(
  food: z.infer<typeof resolveFoodSchema>,
  profile: NutritionMatch["profile"] | null | undefined
): boolean {
  if (
    !isValidPortionAnchor(food.portionAnchor) ||
    food.portionAnchor.unit === food.unit
  ) {
    return true;
  }
  if (!profile) return false;
  const fromFactor = profile.gramsPerUnit[food.portionAnchor.unit];
  const toFactor = profile.gramsPerUnit[food.unit];
  if (
    typeof fromFactor !== "number" ||
    !Number.isFinite(fromFactor) ||
    fromFactor <= 0 ||
    typeof toFactor !== "number" ||
    !Number.isFinite(toFactor) ||
    toFactor <= 0
  ) {
    return false;
  }
  const scale = fromFactor / toFactor;
  return (
    displayMatchesScaledPortion(
      food.portionAnchor.portionMin,
      food.portionMin,
      scale,
      food.unit
    ) &&
    displayMatchesScaledPortion(
      food.portionAnchor.portionMax,
      food.portionMax,
      scale,
      food.unit
    )
  );
}
const MAX_PARALLEL_USDA_LOOKUPS = 3;
const USDA_ENRICHMENT_DEADLINE_MS = 12_000;

function rateLimitedResponse(retryAfterSeconds?: number) {
  const limited = rateLimitedJsonResponse(retryAfterSeconds);
  return NextResponse.json(limited.body, {
    status: limited.status,
    headers: limited.headers,
  });
}

export async function POST(request: Request) {
  const ip = clientIpFromHeaders(request.headers);
  if (
    ip !== "unknown" &&
    !consumeRateLimit(`nutrition:ip:${ip}`, NUTRITION_RATE_LIMIT).allowed
  ) {
    return rateLimitedResponse();
  }

  const bodyAdmission = acquirePublicBody("nutrition");
  if (!bodyAdmission.release) {
    return rateLimitedResponse(bodyAdmission.retryAfterSeconds);
  }

  let body: unknown;
  try {
    const bytes = await readBoundedRequestBody(request, 150_000);
    body = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
    if (
      ip === "unknown" &&
      !consumeRateLimit("nutrition:anonymous", NUTRITION_RATE_LIMIT).allowed
    ) {
      return rateLimitedResponse();
    }
    return NextResponse.json(
      {
        error: {
          code:
            error instanceof RequestBodyTimeoutError
              ? "network_timeout"
              : "invalid_request",
        },
      },
      {
        status:
          error instanceof RequestBodyTooLargeError
            ? 413
            : error instanceof RequestBodyTimeoutError
              ? 408
              : 400,
      }
    );
  } finally {
    bodyAdmission.release();
  }

  const parsed = requestSchema.safeParse(body);
  if (!parsed.success) {
    if (
      ip === "unknown" &&
      !consumeRateLimit("nutrition:anonymous", NUTRITION_RATE_LIMIT).allowed
    ) {
      return rateLimitedResponse();
    }
    return NextResponse.json(
      { error: { code: "invalid_request" } },
      { status: 400 }
    );
  }

  const local = new LocalNutritionProvider();
  const apiKey = getNutritionApiKey();
  const mealContext: MealPlantMilkContext | undefined = parsed.data.mealContext;
  const effectiveFoods = [...parsed.data.foods];
  const localMatches: NutritionMatch[] = effectiveFoods.map((food) =>
    local.resolve(food, mealContext)
  );
  const matches: NutritionMatch[] = [...localMatches];
  const warnings: Array<{ index: number; code: string }> = [];
  let catalogEntryCount: number | undefined;
  const startedAt = performance.now();

  try {
    const hasBearer = Boolean(
      request.headers.get("authorization")?.startsWith("Bearer ")
    );
    let preAuthAccount: Awaited<ReturnType<typeof authenticated>> | null = null;
    let preAuthError: unknown = null;
    let uidRateLimitConsumed = false;
    let anonymousRateLimitConsumed = false;

    // Enforce rate limits BEFORE any Firestore catalog load or expensive catalog matching.
    if (hasBearer) {
      try {
        preAuthAccount = await authenticated(request);
        if (
          !consumeRateLimit(
            `nutrition:uid:${preAuthAccount.user.id}`,
            NUTRITION_RATE_LIMIT
          ).allowed
        ) {
          return rateLimitedResponse();
        }
        uidRateLimitConsumed = true;
      } catch (error) {
        preAuthError = error;
        if (ip === "unknown") {
          if (
            !consumeRateLimit("nutrition:anonymous", NUTRITION_RATE_LIMIT)
              .allowed
          ) {
            return rateLimitedResponse();
          }
          anonymousRateLimitConsumed = true;
        }
      }
    } else if (ip === "unknown") {
      if (
        !consumeRateLimit("nutrition:anonymous", NUTRITION_RATE_LIMIT).allowed
      ) {
        return rateLimitedResponse();
      }
      anonymousRateLimitConsumed = true;
    }

    const catalogDb = getNutritionCatalogDb();
    const catalogIndexes = catalogDb
      ? effectiveFoods.flatMap((food, index) => {
          if (needsServerCatalogCheck(food, matches[index], mealContext))
            return [index];
          if (food.portionAnchor && food.portionAnchor.unit !== food.unit) {
            const stripped = { ...food, portionAnchor: undefined };
            if (
              needsServerCatalogCheck(
                stripped,
                local.resolve(stripped, mealContext),
                mealContext
              )
            ) {
              return [index];
            }
          }
          return [];
        })
      : [];
    const catalogHandled = new Set<number>();
    let loadedCatalogIndex: Awaited<
      ReturnType<typeof loadFirestoreNutritionCatalogIndex>
    > | null = null;
    if (catalogDb && catalogIndexes.length > 0 && !request.signal.aborted) {
      loadedCatalogIndex = await loadFirestoreNutritionCatalogIndex(catalogDb);
      catalogEntryCount = loadedCatalogIndex.entryCount;
      for (const index of catalogIndexes) {
        if (
          !needsServerCatalogCheck(
            effectiveFoods[index],
            matches[index],
            mealContext
          )
        )
          continue;
        const catalogMatch = resolveFromCatalogIndex(
          effectiveFoods[index],
          loadedCatalogIndex,
          matches[index],
          mealContext
        );
        if (!catalogMatch) continue;
        if (catalogMatch.includedInTotal || !matches[index].includedInTotal) {
          matches[index] = catalogMatch;
          catalogHandled.add(index);
        }
      }
    }

    // Drop unverified cross-unit client anchors and re-resolve from displayed units.
    for (let index = 0; index < effectiveFoods.length; index++) {
      const food = effectiveFoods[index];
      if (!food.portionAnchor || food.portionAnchor.unit === food.unit)
        continue;
      const verified =
        crossUnitAnchorVerifiedByProfile(food, matches[index]?.profile) ||
        crossUnitAnchorVerifiedByProfile(food, localMatches[index]?.profile);
      if (verified) continue;
      const stripped = { ...food };
      delete stripped.portionAnchor;
      effectiveFoods[index] = stripped;
      catalogHandled.delete(index);
      const strippedLocal = local.resolve(stripped, mealContext);
      matches[index] = strippedLocal;
      if (
        loadedCatalogIndex &&
        needsServerCatalogCheck(stripped, strippedLocal, mealContext)
      ) {
        const catalogMatch = resolveFromCatalogIndex(
          stripped,
          loadedCatalogIndex,
          strippedLocal,
          mealContext
        );
        if (
          catalogMatch &&
          (catalogMatch.includedInTotal || !strippedLocal.includedInTotal)
        ) {
          matches[index] = catalogMatch;
          catalogHandled.add(index);
        }
      }
    }

    const remoteIndexes = apiKey
      ? matches.flatMap((match, index) =>
          !match.includedInTotal &&
          !catalogHandled.has(index) &&
          supportsUsdaPortionUnit(
            effectiveFoodEstimate(effectiveFoods[index]).unit
          ) &&
          !isCompositeIdentity(match.identity) &&
          !blocksUsdaLiveLookup(effectiveFoods[index], mealContext)
            ? [index]
            : []
        )
      : [];
    if (apiKey && remoteIndexes.length > 0 && !request.signal.aborted) {
      const deadline = new AbortController();
      const timeout = setTimeout(
        () => deadline.abort(),
        USDA_ENRICHMENT_DEADLINE_MS
      );
      const signal = AbortSignal.any([request.signal, deadline.signal]);
      let stopAuthentication: () => void = () => {};
      const stopped = new Promise<null>((resolve) => {
        const stop = () => resolve(null);
        signal.addEventListener("abort", stop, { once: true });
        stopAuthentication = () => signal.removeEventListener("abort", stop);
      });
      const completed = new Set<number>();
      try {
        // Local reference/demo resolution remains public. A provider-backed
        // lookup requires the same verified trial account as Live analysis.
        let remoteAccount: Awaited<ReturnType<typeof authenticated>>;
        if (preAuthAccount) {
          remoteAccount = preAuthAccount;
        } else if (preAuthError !== null) {
          return apiError(preAuthError);
        } else {
          try {
            const account = await Promise.race([
              authenticated(request),
              stopped,
            ]);
            if (account === null) {
              if (
                ip === "unknown" &&
                !anonymousRateLimitConsumed &&
                !consumeRateLimit("nutrition:anonymous", NUTRITION_RATE_LIMIT)
                  .allowed
              ) {
                return rateLimitedResponse();
              }
              for (const index of remoteIndexes) {
                warnings.push({
                  index,
                  code: deadline.signal.aborted ? "timeout" : "canceled",
                });
              }
              return NextResponse.json({
                matches,
                provider: "usda-fdc",
                warnings,
              });
            }
            remoteAccount = account;
          } catch (error) {
            if (
              ip === "unknown" &&
              !anonymousRateLimitConsumed &&
              !consumeRateLimit("nutrition:anonymous", NUTRITION_RATE_LIMIT)
                .allowed
            ) {
              return rateLimitedResponse();
            }
            return apiError(error);
          }
        }
        stopAuthentication();
        if (
          !uidRateLimitConsumed &&
          !consumeRateLimit(
            `nutrition:uid:${remoteAccount.user.id}`,
            NUTRITION_RATE_LIMIT
          ).allowed
        ) {
          return rateLimitedResponse();
        }
        const usda = new UsdaNutritionClient(
          apiKey,
          async () =>
            (
              await reserveHourlyUsdaCall(
                remoteAccount.db,
                remoteAccount.user.id
              )
            ).allowed,
          remoteAccount.user.id
        );
        let next = 0;
        const worker = async () => {
          while (next < remoteIndexes.length && !signal.aborted) {
            // Taking an index is synchronous; workers cannot claim it twice.
            const index = remoteIndexes[next++];
            try {
              const remote = await usda.resolve(effectiveFoods[index], signal);
              if (remote.includedInTotal) matches[index] = remote;
            } catch (error) {
              warnings.push({
                index,
                code: deadline.signal.aborted
                  ? "timeout"
                  : error instanceof UsdaNutritionError
                    ? error.code
                    : "unavailable",
              });
            } finally {
              completed.add(index);
            }
          }
        };
        await Promise.all(
          Array.from(
            {
              length: Math.min(MAX_PARALLEL_USDA_LOOKUPS, remoteIndexes.length),
            },
            () => worker()
          )
        );
        if (deadline.signal.aborted) {
          for (const index of remoteIndexes) {
            if (!completed.has(index))
              warnings.push({ index, code: "timeout" });
          }
        }
      } finally {
        clearTimeout(timeout);
        stopAuthentication();
      }
    }

    warnings.sort((left, right) => left.index - right.index);
    const response = {
      matches,
      provider: apiKey ? "usda-fdc" : "kcalcue-reference",
      ...(warnings.length > 0 ? { warnings } : {}),
    };
    return NextResponse.json(response);
  } finally {
    const includedCount = matches.filter(
      (match) => match.includedInTotal
    ).length;
    const warningCodes = [
      ...new Set(warnings.map((warning) => warning.code)),
    ].sort();
    logSafeTiming({
      operation: "nutrition-resolve",
      provider: apiKey ? "usda-fdc" : "kcalcue-reference",
      nutritionResolveMs: elapsedMs(startedAt),
      totalMs: elapsedMs(startedAt),
      resolvedCount: matches.length,
      includedCount,
      ...(catalogEntryCount !== undefined ? { catalogEntryCount } : {}),
      ...(warningCodes.length > 0 ? { warningCodes } : {}),
    });
  }
}
