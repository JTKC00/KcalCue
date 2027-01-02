import type { Firestore } from "firebase-admin/firestore";
import { FieldPath, Timestamp } from "firebase-admin/firestore";
import { HttpError } from "@/lib/server/auth";
import { expireUnattachedPhotoAsset } from "./photo-assets";
import {
  isValidPhotoCursorPath,
  runPhotoAssetScanBatch,
  type PhotoScannerCursorCodec,
} from "./photo-scanner";

const cursorPath = "kcalcuePhotoExpiry/current";

interface ExpiryCursor {
  lastPath: string;
  lastExpiresAt: Timestamp;
}

function validCursor(
  data: FirebaseFirestore.DocumentData | undefined
): ExpiryCursor | null {
  if (!data || (data.lastPath === null && data.lastExpiresAt === null))
    return null;
  if (
    !isValidPhotoCursorPath(data.lastPath) ||
    !(data.lastExpiresAt instanceof Timestamp)
  )
    throw new HttpError(503, "photo_expiry_cursor_corrupt");
  return { lastPath: data.lastPath, lastExpiresAt: data.lastExpiresAt };
}

function sameCursor(a: ExpiryCursor | null, b: ExpiryCursor | null) {
  return a === null
    ? b === null
    : b !== null &&
        a.lastPath === b.lastPath &&
        a.lastExpiresAt.isEqual(b.lastExpiresAt);
}

const expiryCursorCodec: PhotoScannerCursorCodec<ExpiryCursor> = {
  read: validCursor,
  startAfter: (query, cursor) =>
    query.startAfter(cursor.lastExpiresAt, cursor.lastPath),
  fromLastDoc: (last) => {
    if (!last) return null;
    const expiresAt = last.data().expiresAt;
    if (!(expiresAt instanceof Timestamp))
      throw new HttpError(503, "photo_registry_corrupt");
    return {
      lastPath: last.ref.path,
      lastExpiresAt: expiresAt,
    };
  },
  equals: sameCursor,
  serialize: (cursor) => ({
    lastPath: cursor?.lastPath ?? null,
    lastExpiresAt: cursor?.lastExpiresAt ?? null,
  }),
  toCursorPath: (cursor) => cursor?.lastPath ?? null,
};

export interface PhotoExpiryBatchResult {
  scanned: number;
  wrapped: boolean;
  cursor: string | null;
  outcomes: Array<{
    path: string;
    result: "deleting" | "invalid_path" | "error";
    code?: string;
  }>;
}

// The query finds only expired, unattached reservations. Each candidate is
// rechecked by the registry transaction so attach/expiry races are safe.
// This source-only batch has no scheduler and does not delete object bytes.
export async function runPhotoExpiryBatch(
  db: Firestore,
  maxItems = 5,
  now = Timestamp.now()
): Promise<PhotoExpiryBatchResult> {
  return runPhotoAssetScanBatch<"deleting", ExpiryCursor>({
    db,
    cursorPath,
    query: db
      .collectionGroup("photoAssets")
      .where("state", "in", ["uploading", "staged"])
      .where("expiresAt", "<=", now)
      .orderBy("expiresAt")
      .orderBy(FieldPath.documentId()),
    maxItems,
    invalidBatchCode: "invalid_photo_expiry_batch",
    cursorConflictCode: "photo_expiry_cursor_conflict",
    codec: expiryCursorCodec,
    processItem: async (uid, uploadId) => {
      const asset = await expireUnattachedPhotoAsset(db, uid, uploadId, now);
      return asset.state === "deleting"
        ? "deleting"
        : { result: "error", code: "photo_expiry_state_changed" };
    },
  });
}
