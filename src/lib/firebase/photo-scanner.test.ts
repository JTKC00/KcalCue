import { describe, expect, it, vi } from "vitest";
import type {
  DocumentData,
  Firestore,
  Query,
  QueryDocumentSnapshot,
} from "firebase-admin/firestore";
import { Timestamp } from "firebase-admin/firestore";
import { HttpError } from "@/lib/server/auth";
import {
  isValidPhotoCursorPath,
  parsePhotoAssetPath,
  runPhotoAssetScanBatch,
  type PhotoScannerCursorCodec,
} from "./photo-scanner";

const UUID_A = "11111111-1111-1111-1111-111111111111";
const UUID_B = "22222222-2222-2222-2222-222222222222";
const UUID_C = "33333333-3333-3333-3333-333333333333";

function makeDoc(path: string, data: DocumentData = {}): QueryDocumentSnapshot {
  return {
    ref: { path },
    data: () => data,
  } as unknown as QueryDocumentSnapshot;
}

function makeFakeFirestore(options: {
  initialCursor?: DocumentData;
  txCursor?: DocumentData;
  docs: QueryDocumentSnapshot[];
  wrappedDocs?: QueryDocumentSnapshot[];
}) {
  let cursorDoc = options.initialCursor;
  const writtenCursors: DocumentData[] = [];
  const startAfterCalls: unknown[][] = [];

  const cursorRef = {
    get: vi.fn(async () => ({
      data: () => cursorDoc,
    })),
  };

  const makeQuery = (useWrapped: boolean): Query =>
    ({
      startAfter: vi.fn((...args: unknown[]) => {
        startAfterCalls.push(args);
        return {
          limit: vi.fn(() => ({
            get: vi.fn(async () => ({
              empty: options.docs.length === 0,
              size: options.docs.length,
              docs: options.docs,
            })),
          })),
        };
      }),
      limit: vi.fn(() => ({
        get: vi.fn(async () => {
          const resultDocs = useWrapped
            ? (options.wrappedDocs ?? [])
            : options.docs;
          return {
            empty: resultDocs.length === 0,
            size: resultDocs.length,
            docs: resultDocs,
          };
        }),
      })),
    }) as unknown as Query;

  const query = makeQuery(options.wrappedDocs !== undefined);

  const db = {
    doc: vi.fn(() => cursorRef),
    runTransaction: vi.fn(
      async (
        fn: (tx: {
          get: () => Promise<{ data: () => DocumentData | undefined }>;
          set: (_ref: unknown, data: DocumentData) => void;
        }) => Promise<unknown>
      ) => {
        const tx = {
          get: vi.fn(async () => ({
            data: () =>
              "txCursor" in options ? options.txCursor : options.initialCursor,
          })),
          set: vi.fn((_ref: unknown, data: DocumentData) => {
            cursorDoc = data;
            writtenCursors.push(data);
          }),
        };
        return fn(tx);
      }
    ),
  } as unknown as Firestore;

  return { db, query, writtenCursors, startAfterCalls };
}

describe("photo-scanner helpers", () => {
  describe("isValidPhotoCursorPath", () => {
    it("accepts valid photoAssets document paths", () => {
      expect(
        isValidPhotoCursorPath(`kcalcueUsers/user-1/photoAssets/${UUID_A}`)
      ).toBe(true);
      expect(isValidPhotoCursorPath(`photoAssets/${UUID_A}`)).toBe(true);
      expect(isValidPhotoCursorPath(`aaa/foreign/photoAssets/${UUID_A}`)).toBe(
        true
      );
    });

    it("rejects non-strings, control characters, oversized paths, and malformed segments", () => {
      expect(isValidPhotoCursorPath(null)).toBe(false);
      expect(isValidPhotoCursorPath(123)).toBe(false);
      expect(isValidPhotoCursorPath("")).toBe(false);
      expect(isValidPhotoCursorPath("wrong")).toBe(false);
      expect(isValidPhotoCursorPath("../wrong")).toBe(false);
      expect(
        isValidPhotoCursorPath(`kcalcueUsers/user-1/other/${UUID_A}`)
      ).toBe(false);
      expect(
        isValidPhotoCursorPath(
          `kcalcueUsers/user-1/photoAssets/${UUID_A}/extra`
        )
      ).toBe(false);
      expect(
        isValidPhotoCursorPath(`kcalcueUsers//photoAssets/${UUID_A}`)
      ).toBe(false);
      expect(
        isValidPhotoCursorPath(`kcalcueUsers/user-1/photoAssets/${UUID_A}\n`)
      ).toBe(false);
      expect(
        isValidPhotoCursorPath(
          `kcalcueUsers/${"a".repeat(1020)}/photoAssets/${UUID_A}`
        )
      ).toBe(false);
    });
  });

  describe("parsePhotoAssetPath", () => {
    it("extracts uid and uploadId for canonical kcalcueUsers photo asset paths", () => {
      expect(
        parsePhotoAssetPath(`kcalcueUsers/user-123/photoAssets/${UUID_A}`)
      ).toEqual({
        uid: "user-123",
        uploadId: UUID_A,
      });
    });

    it("returns null for foreign collections or non-UUID upload IDs", () => {
      expect(
        parsePhotoAssetPath(`aaa/foreign/photoAssets/${UUID_A}`)
      ).toBeNull();
      expect(
        parsePhotoAssetPath("kcalcueUsers/user-123/photoAssets/not-a-uuid")
      ).toBeNull();
      expect(
        parsePhotoAssetPath(`kcalcueUsers/a/b/photoAssets/${UUID_A}`)
      ).toBeNull();
    });
  });

  describe("runPhotoAssetScanBatch", () => {
    it("rejects invalid maxItems values with the caller's 400 error code", async () => {
      const { db, query } = makeFakeFirestore({ docs: [] });
      for (const maxItems of [0, 11, -1, 1.5, Number.NaN]) {
        await expect(
          runPhotoAssetScanBatch({
            db,
            cursorPath: "cursor/current",
            query,
            maxItems,
            invalidBatchCode: "invalid_test_batch",
            cursorCorruptCode: "test_cursor_corrupt",
            cursorConflictCode: "test_cursor_conflict",
            processItem: async () => "ok",
          })
        ).rejects.toMatchObject({ status: 400, code: "invalid_test_batch" });
      }
    });

    it("rejects a corrupt persisted cursor with 503", async () => {
      const { db, query } = makeFakeFirestore({
        initialCursor: { lastPath: "../bad" },
        docs: [],
      });
      await expect(
        runPhotoAssetScanBatch({
          db,
          cursorPath: "cursor/current",
          query,
          maxItems: 5,
          invalidBatchCode: "invalid_test_batch",
          cursorCorruptCode: "test_cursor_corrupt",
          cursorConflictCode: "test_cursor_conflict",
          processItem: async () => "ok",
        })
      ).rejects.toMatchObject({ status: 503, code: "test_cursor_corrupt" });
    });

    it("wraps around to the start of the query when a cursor page is empty", async () => {
      const previousPath = `kcalcueUsers/zz-last/photoAssets/${UUID_B}`;
      const wrappedPath = `kcalcueUsers/aa-first/photoAssets/${UUID_A}`;
      const { db, query, writtenCursors, startAfterCalls } = makeFakeFirestore({
        initialCursor: { lastPath: previousPath },
        docs: [],
        wrappedDocs: [makeDoc(wrappedPath)],
      });

      const result = await runPhotoAssetScanBatch({
        db,
        cursorPath: "cursor/current",
        query,
        maxItems: 5,
        invalidBatchCode: "invalid_test_batch",
        cursorCorruptCode: "test_cursor_corrupt",
        cursorConflictCode: "test_cursor_conflict",
        processItem: async (uid, uploadId) => {
          expect(uid).toBe("aa-first");
          expect(uploadId).toBe(UUID_A);
          return "processed";
        },
      });

      expect(startAfterCalls).toEqual([[previousPath]]);
      expect(result).toEqual({
        scanned: 1,
        wrapped: true,
        cursor: wrappedPath,
        outcomes: [{ path: wrappedPath, result: "processed" }],
      });
      expect(writtenCursors).toHaveLength(1);
      expect(writtenCursors[0]).toMatchObject({ lastPath: wrappedPath });
      expect(writtenCursors[0]?.updatedAt).toBeInstanceOf(Timestamp);
    });

    it("throws 409 on transactional cursor conflict without processing items", async () => {
      const docPath = `kcalcueUsers/u1/photoAssets/${UUID_A}`;
      const otherPath = `kcalcueUsers/u2/photoAssets/${UUID_B}`;
      const { db, query, writtenCursors } = makeFakeFirestore({
        initialCursor: { lastPath: null },
        txCursor: { lastPath: otherPath },
        docs: [makeDoc(docPath)],
      });
      const processItem = vi.fn(async () => "ok" as const);

      await expect(
        runPhotoAssetScanBatch({
          db,
          cursorPath: "cursor/current",
          query,
          maxItems: 5,
          invalidBatchCode: "invalid_test_batch",
          cursorCorruptCode: "test_cursor_corrupt",
          cursorConflictCode: "test_cursor_conflict",
          processItem,
        })
      ).rejects.toMatchObject({ status: 409, code: "test_cursor_conflict" });

      expect(writtenCursors).toHaveLength(0);
      expect(processItem).not.toHaveBeenCalled();
    });

    it("stops early when beforeItem returns false and reports stoppedEarly with scanned = outcomes.length", async () => {
      const doc1 = makeDoc(`kcalcueUsers/u1/photoAssets/${UUID_A}`);
      const doc2 = makeDoc(`kcalcueUsers/u2/photoAssets/${UUID_B}`);
      const doc3 = makeDoc(`kcalcueUsers/u3/photoAssets/${UUID_C}`);
      const { db, query } = makeFakeFirestore({ docs: [doc1, doc2, doc3] });

      let calls = 0;
      const seenByOnDoc: string[] = [];
      const processed: string[] = [];

      const result = await runPhotoAssetScanBatch({
        db,
        cursorPath: "cursor/current",
        query,
        maxItems: 5,
        invalidBatchCode: "invalid_test_batch",
        cursorCorruptCode: "test_cursor_corrupt",
        cursorConflictCode: "test_cursor_conflict",
        beforeItem: async () => {
          calls += 1;
          return calls <= 1;
        },
        onDoc: (doc) => {
          seenByOnDoc.push(doc.ref.path);
        },
        processItem: async (_uid, uploadId) => {
          processed.push(uploadId);
          return "done";
        },
      });

      expect(result).toEqual({
        scanned: 1,
        wrapped: false,
        cursor: doc3.ref.path,
        stoppedEarly: true,
        outcomes: [{ path: doc1.ref.path, result: "done" }],
      });
      expect(seenByOnDoc).toEqual([doc1.ref.path]);
      expect(processed).toEqual([UUID_A]);
    });

    it("runs onDoc before parsePhotoAssetPath and normalizes thrown errors", async () => {
      const foreign = makeDoc(`aaa/foreign/photoAssets/${UUID_A}`);
      const httpErrDoc = makeDoc(`kcalcueUsers/u1/photoAssets/${UUID_B}`);
      const unknownErrDoc = makeDoc(`kcalcueUsers/u2/photoAssets/${UUID_C}`);
      const { db, query } = makeFakeFirestore({
        docs: [foreign, httpErrDoc, unknownErrDoc],
      });
      const observedPaths: string[] = [];

      const result = await runPhotoAssetScanBatch({
        db,
        cursorPath: "cursor/current",
        query,
        maxItems: 5,
        invalidBatchCode: "invalid_test_batch",
        cursorCorruptCode: "test_cursor_corrupt",
        cursorConflictCode: "test_cursor_conflict",
        onDoc: (doc) => {
          observedPaths.push(doc.ref.path);
        },
        processItem: async (_uid, uploadId) => {
          if (uploadId === UUID_B) {
            throw new HttpError(409, "photo_object_conflict");
          }
          throw new Error("boom");
        },
      });

      expect(observedPaths).toEqual([
        foreign.ref.path,
        httpErrDoc.ref.path,
        unknownErrDoc.ref.path,
      ]);
      expect(result.stoppedEarly).toBeUndefined();
      expect(result.outcomes).toEqual([
        { path: foreign.ref.path, result: "invalid_path" },
        {
          path: httpErrDoc.ref.path,
          result: "error",
          code: "photo_object_conflict",
        },
        {
          path: unknownErrDoc.ref.path,
          result: "error",
          code: "service_unavailable",
        },
      ]);
    });

    it("supports a custom composite cursor codec and structured error outcomes", async () => {
      const ts1 = Timestamp.fromMillis(1_700_000_000_000);
      const ts2 = Timestamp.fromMillis(1_700_000_010_000);
      const prevPath = `kcalcueUsers/u1/photoAssets/${UUID_A}`;
      const nextPath = `kcalcueUsers/u2/photoAssets/${UUID_B}`;
      const { db, query, writtenCursors, startAfterCalls } = makeFakeFirestore({
        initialCursor: { lastPath: prevPath, lastExpiresAt: ts1 },
        docs: [makeDoc(nextPath, { expiresAt: ts2 })],
      });

      interface CustomCursor {
        lastPath: string;
        lastExpiresAt: Timestamp;
      }
      const codec: PhotoScannerCursorCodec<CustomCursor> = {
        read: (data) => {
          if (!data || (data.lastPath === null && data.lastExpiresAt === null))
            return null;
          if (
            !isValidPhotoCursorPath(data.lastPath) ||
            !(data.lastExpiresAt instanceof Timestamp)
          )
            throw new HttpError(503, "custom_cursor_corrupt");
          return { lastPath: data.lastPath, lastExpiresAt: data.lastExpiresAt };
        },
        startAfter: (q, c) => q.startAfter(c.lastExpiresAt, c.lastPath),
        fromLastDoc: (doc) =>
          doc
            ? {
                lastPath: doc.ref.path,
                lastExpiresAt: doc.data().expiresAt as Timestamp,
              }
            : null,
        equals: (a, b) =>
          a === null
            ? b === null
            : b !== null &&
              a.lastPath === b.lastPath &&
              a.lastExpiresAt.isEqual(b.lastExpiresAt),
        serialize: (c) => ({
          lastPath: c?.lastPath ?? null,
          lastExpiresAt: c?.lastExpiresAt ?? null,
        }),
        toCursorPath: (c) => c?.lastPath ?? null,
      };

      const result = await runPhotoAssetScanBatch<"deleting", CustomCursor>({
        db,
        cursorPath: "cursor/current",
        query,
        maxItems: 5,
        invalidBatchCode: "invalid_custom_batch",
        cursorConflictCode: "custom_cursor_conflict",
        codec,
        processItem: async () => ({
          result: "error",
          code: "photo_expiry_state_changed",
        }),
      });

      expect(startAfterCalls).toEqual([[ts1, prevPath]]);
      expect(result).toEqual({
        scanned: 1,
        wrapped: false,
        cursor: nextPath,
        outcomes: [
          {
            path: nextPath,
            result: "error",
            code: "photo_expiry_state_changed",
          },
        ],
      });
      expect(writtenCursors[0]).toMatchObject({
        lastPath: nextPath,
        lastExpiresAt: ts2,
      });
    });
  });
});
