import type { RateLimitConfig } from "./rate-limit";

type PublicBodyRoute = "analyze" | "nutrition";

interface Bucket {
  tokens: number;
  updatedAt: number;
}

interface Config {
  maxConcurrent: number;
  routes: Record<PublicBodyRoute, RateLimitConfig>;
}

interface PoolConfig {
  // The trial service allows four requests per instance. Keep combined public
  // and authenticated body reads below four so meal and status APIs retain
  // capacity even during concurrent uploads.
  maxTotalConcurrent: number;
  public: Config;
  authenticated: {
    maxConcurrent: number;
  };
}

export type BodyAdmissionResult =
  | { release: () => void; retryAfterSeconds?: never }
  | { release?: never; retryAfterSeconds: number };

const config: Config = {
  // The trial service allows four requests per instance. Leave capacity for
  // authenticated callers plus meal and status APIs even when public callers
  // stall during body upload.
  maxConcurrent: 2,
  // These are broad process-local backstops, independent of forwarded IPs.
  // The narrower per-IP and durable paid-provider limits still apply.
  routes: {
    analyze: { limit: 60, windowMs: 60_000 },
    nutrition: { limit: 180, windowMs: 60_000 },
  },
};

const poolConfig: PoolConfig = {
  maxTotalConcurrent: 3,
  public: config,
  authenticated: {
    maxConcurrent: 2,
  },
};

export function createPublicBodyAdmission(settings: Config = config) {
  const buckets = new Map<PublicBodyRoute, Bucket>();
  let inFlight = 0;

  return function acquire(route: PublicBodyRoute): BodyAdmissionResult {
    if (inFlight >= settings.maxConcurrent) return { retryAfterSeconds: 5 };

    const now = Date.now();
    const { limit, windowMs } = settings.routes[route];
    const previous = buckets.get(route);
    const tokens = Math.min(
      limit,
      (previous?.tokens ?? limit) +
        (Math.max(0, now - (previous?.updatedAt ?? now)) * limit) / windowMs
    );
    if (tokens < 1) {
      buckets.set(route, { tokens, updatedAt: now });
      return {
        retryAfterSeconds: Math.max(
          1,
          Math.ceil(((1 - tokens) * windowMs) / limit / 1000)
        ),
      };
    }

    buckets.set(route, { tokens: tokens - 1, updatedAt: now });
    inFlight++;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        inFlight--;
      },
    };
  };
}

export function createBodyAdmissionPools(settings: PoolConfig = poolConfig) {
  const buckets = new Map<PublicBodyRoute, Bucket>();
  let publicInFlight = 0;
  let authenticatedInFlight = 0;

  function acquirePublicBody(route: PublicBodyRoute): BodyAdmissionResult {
    if (
      publicInFlight >= settings.public.maxConcurrent ||
      publicInFlight + authenticatedInFlight >= settings.maxTotalConcurrent
    ) {
      return { retryAfterSeconds: 5 };
    }

    const now = Date.now();
    const { limit, windowMs } = settings.public.routes[route];
    const previous = buckets.get(route);
    const tokens = Math.min(
      limit,
      (previous?.tokens ?? limit) +
        (Math.max(0, now - (previous?.updatedAt ?? now)) * limit) / windowMs
    );
    if (tokens < 1) {
      buckets.set(route, { tokens, updatedAt: now });
      return {
        retryAfterSeconds: Math.max(
          1,
          Math.ceil(((1 - tokens) * windowMs) / limit / 1000)
        ),
      };
    }

    buckets.set(route, { tokens: tokens - 1, updatedAt: now });
    publicInFlight++;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        publicInFlight--;
      },
    };
  }

  function acquireAuthenticatedBody(): BodyAdmissionResult {
    if (
      authenticatedInFlight >= settings.authenticated.maxConcurrent ||
      publicInFlight + authenticatedInFlight >= settings.maxTotalConcurrent
    ) {
      return { retryAfterSeconds: 5 };
    }

    authenticatedInFlight++;
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        authenticatedInFlight--;
      },
    };
  }

  return { acquirePublicBody, acquireAuthenticatedBody };
}

const defaultPools = createBodyAdmissionPools();

export const acquirePublicBody = defaultPools.acquirePublicBody;
export const acquireAuthenticatedBody = defaultPools.acquireAuthenticatedBody;
