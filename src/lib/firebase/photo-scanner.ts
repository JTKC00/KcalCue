import type {
  DocumentData,
  Firestore,
  Query,
  QueryDocumentSnapshot,
} from "firebase-admin/firestore";
import { Timestamp } from "firebase-admin/firestore";
import { HttpError } from "@/lib/server/auth";

const PHOTO_ASSET_PATH_RE =
  /^kcalcueUsers\/([^/]+)\/photoAssets\/([0-9a-fA-F-]{36})$/;

export interface ParsedPhotoAssetPath {
  uid: string;
  uploadId: string;
}

export function parsePhotoAssetPath(path: string): ParsedPhotoAssetPath | null {
  const match = PHOTO_ASSET_PATH_RE.exec(path);
  if (!match) return null;
  return { uid: match[1], uploadId: match[2] };
}

export function isValidPhotoCursorPath(path: unknown): path is string {
  if (
    typeof path !== "string" ||
    path.length > 1024 ||
    /[\x00-\x1f]/u.test(path)
  )
    return false;
  const segments = path.split("/");
  return (
    segments.length >= 2 &&
    segments.length % 2 === 0 &&
    segments.every(Boolean) &&
    segments.at(-2) === "photoAssets"
  );
}

export interface PhotoScannerCursorCodec<TCursor> {
  read(data: DocumentData | undefined): TCursor | null;
  startAfter(query: Query, cursor: TCursor): Query;
  fromLastDoc(doc: QueryDocumentSnapshot | undefined): TCursor | null;
  equals(a: TCursor | null, b: TCursor | null): boolean;
  serialize(cursor: TCursor | null): DocumentData;
  toCursorPath(cursor: TCursor | null): string | null;
}

export function createPathPhotoCursorCodec(
  corruptCode: string
): PhotoScannerCursorCodec<string> {
  return {
    read(data) {
      const previous = data?.lastPath ?? null;
      if (previous !== null && !isValidPhotoCursorPath(previous)) {
        throw new HttpError(503, corruptCode);
      }
      return previous;
    },
    startAfter(query, cursor) {
      return query.startAfter(cursor);
    },
    fromLastDoc(doc) {
      return doc?.ref.path ?? null;
    },
    equals(a, b) {
      return a === b;
    },
    serialize(cursor) {
      return { lastPath: cursor };
    },
    toCursorPath(cursor) {
      return cursor;
    },
  };
}

export interface PhotoScanOutcome<TResult extends string> {
  path: string;
  result: TResult | "invalid_path" | "error";
  code?: string;
}

export type PhotoScanProcessResult<TResult extends string> =
  TResult | { result: TResult } | { result: "error"; code: string };

export interface PhotoScanBatchResult<TResult extends string> {
  scanned: number;
  wrapped: boolean;
  cursor: string | null;
  stoppedEarly?: boolean;
  outcomes: Array<PhotoScanOutcome<TResult>>;
}

interface PhotoScanBatchBaseOptions<TResult extends string> {
  db: Firestore;
  cursorPath: string;
  query: Query;
  maxItems: number;
  invalidBatchCode: string;
  cursorConflictCode: string;
  beforeItem?: () => Promise<boolean>;
  onDoc?: (doc: QueryDocumentSnapshot) => void;
  processItem: (
    uid: string,
    uploadId: string,
    doc: QueryDocumentSnapshot
  ) => Promise<PhotoScanProcessResult<TResult>>;
}

export type PhotoScanBatchOptions<
  TResult extends string,
  TCursor = string,
> = PhotoScanBatchBaseOptions<TResult> &
  (
    | {
        codec: PhotoScannerCursorCodec<TCursor>;
        cursorCorruptCode?: never;
      }
    | {
        codec?: undefined;
        cursorCorruptCode: string;
      }
  );

export async function runPhotoAssetScanBatch<
  TResult extends string,
  TCursor = string,
>(
  options: PhotoScanBatchOptions<TResult, TCursor>
): Promise<PhotoScanBatchResult<TResult>> {
  const {
    db,
    cursorPath,
    query,
    maxItems,
    invalidBatchCode,
    cursorConflictCode,
    beforeItem,
    onDoc,
    processItem,
  } = options;
  if (!Number.isInteger(maxItems) || maxItems < 1 || maxItems > 10)
    throw new HttpError(400, invalidBatchCode);

  const codec = (options.codec ??
    createPathPhotoCursorCodec(
      options.cursorCorruptCode
    )) as PhotoScannerCursorCodec<TCursor>;

  const cursorRef = db.doc(cursorPath);
  const before = await cursorRef.get();
  const previous = codec.read(before.data());

  let page = await (
    previous === null ? query : codec.startAfter(query, previous)
  )
    .limit(maxItems)
    .get();
  let wrapped = false;
  if (page.empty && previous !== null) {
    page = await query.limit(maxItems).get();
    wrapped = true;
  }

  const next = codec.fromLastDoc(page.docs.at(-1));
  await db.runTransaction(async (tx) => {
    const current = codec.read((await tx.get(cursorRef)).data());
    if (!codec.equals(current, previous))
      throw new HttpError(409, cursorConflictCode);
    tx.set(cursorRef, {
      ...codec.serialize(next),
      updatedAt: Timestamp.now(),
    });
  });

  let stoppedEarly = false;
  const outcomes: Array<PhotoScanOutcome<TResult>> = [];
  for (const doc of page.docs) {
    if (beforeItem && !(await beforeItem())) {
      stoppedEarly = true;
      break;
    }
    onDoc?.(doc);
    const parsed = parsePhotoAssetPath(doc.ref.path);
    if (!parsed) {
      outcomes.push({ path: doc.ref.path, result: "invalid_path" });
      continue;
    }
    try {
      const outcome = await processItem(parsed.uid, parsed.uploadId, doc);
      if (typeof outcome === "string") {
        outcomes.push({ path: doc.ref.path, result: outcome });
      } else if ("code" in outcome) {
        outcomes.push({
          path: doc.ref.path,
          result: outcome.result,
          code: outcome.code,
        });
      } else {
        outcomes.push({ path: doc.ref.path, result: outcome.result });
      }
    } catch (error) {
      outcomes.push({
        path: doc.ref.path,
        result: "error",
        code: error instanceof HttpError ? error.code : "service_unavailable",
      });
    }
  }

  return {
    scanned: outcomes.length,
    wrapped,
    cursor: codec.toCursorPath(next),
    outcomes,
    ...(stoppedEarly ? { stoppedEarly: true } : {}),
  };
}
