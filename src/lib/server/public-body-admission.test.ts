/** @vitest-environment node */
import { describe, expect, it, vi } from "vitest";
import {
  createBodyAdmissionPools,
  createPublicBodyAdmission,
} from "./public-body-admission";

const settings = {
  maxConcurrent: 2,
  routes: {
    analyze: { limit: 3, windowMs: 60_000 },
    nutrition: { limit: 3, windowMs: 60_000 },
  },
};

describe("public request-body admission", () => {
  it("keeps two shared body slots free of spoofable IP keys and releases each once", () => {
    const acquire = createPublicBodyAdmission(settings);
    const first = acquire("analyze");
    const second = acquire("nutrition");
    expect(first.release).toBeTypeOf("function");
    expect(second.release).toBeTypeOf("function");
    expect(acquire("analyze")).toEqual({ retryAfterSeconds: 5 });

    first.release?.();
    first.release?.();
    const next = acquire("analyze");
    expect(next.release).toBeTypeOf("function");
    next.release?.();
    second.release?.();
  });

  it("retains a fixed route budget independent of caller headers", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-09-27T00:00:00Z"));
      const acquire = createPublicBodyAdmission(settings);
      for (let attempt = 0; attempt < 3; attempt++) {
        acquire("analyze").release?.();
      }
      expect(acquire("analyze")).toEqual({ retryAfterSeconds: 20 });
      expect(acquire("nutrition").release).toBeTypeOf("function");
      vi.advanceTimersByTime(20_000);
      expect(acquire("analyze").release).toBeTypeOf("function");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("coordinated public and authenticated body admission pools", () => {
  it("admits authenticated callers while two unauthenticated uploads stall and caps total concurrency at 3", () => {
    const { acquirePublicBody, acquireAuthenticatedBody } =
      createBodyAdmissionPools();
    const pub1 = acquirePublicBody("nutrition");
    const pub2 = acquirePublicBody("nutrition");
    expect(pub1.release).toBeTypeOf("function");
    expect(pub2.release).toBeTypeOf("function");

    // A third unauthenticated caller is rejected by the public cap.
    expect(acquirePublicBody("analyze")).toEqual({ retryAfterSeconds: 5 });

    // An authenticated caller is admitted via the dedicated authenticated pool.
    const auth1 = acquireAuthenticatedBody();
    expect(auth1.release).toBeTypeOf("function");

    // Total concurrent reads are capped at 3 (< 4 Cloud Run instance limit).
    expect(acquireAuthenticatedBody()).toEqual({ retryAfterSeconds: 5 });

    // Releasing auth1 (idempotently) allows another authenticated read while public slots stay held.
    auth1.release?.();
    auth1.release?.();
    const auth2 = acquireAuthenticatedBody();
    expect(auth2.release).toBeTypeOf("function");

    auth2.release?.();
    pub1.release?.();
    pub2.release?.();
  });

  it("allows two concurrent authenticated reads when public traffic is idle without exceeding total cap", () => {
    const { acquirePublicBody, acquireAuthenticatedBody } =
      createBodyAdmissionPools();
    const auth1 = acquireAuthenticatedBody();
    const auth2 = acquireAuthenticatedBody();
    expect(auth1.release).toBeTypeOf("function");
    expect(auth2.release).toBeTypeOf("function");
    expect(acquireAuthenticatedBody()).toEqual({ retryAfterSeconds: 5 });

    // One public slot still fits under the 3-request total cap.
    const pub1 = acquirePublicBody("analyze");
    expect(pub1.release).toBeTypeOf("function");
    expect(acquirePublicBody("nutrition")).toEqual({ retryAfterSeconds: 5 });

    pub1.release?.();
    auth1.release?.();
    auth2.release?.();
  });

  it("does not let public route budget exhaustion block authenticated callers", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-09-27T00:00:00Z"));
      const { acquirePublicBody, acquireAuthenticatedBody } =
        createBodyAdmissionPools({
          maxTotalConcurrent: 3,
          public: settings,
          authenticated: { maxConcurrent: 2 },
        });
      for (let attempt = 0; attempt < 3; attempt++) {
        acquirePublicBody("analyze").release?.();
      }
      expect(acquirePublicBody("analyze")).toEqual({ retryAfterSeconds: 20 });

      const auth = acquireAuthenticatedBody();
      expect(auth.release).toBeTypeOf("function");
      auth.release?.();
    } finally {
      vi.useRealTimers();
    }
  });
});
