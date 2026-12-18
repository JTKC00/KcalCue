import type { Firestore } from "firebase-admin/firestore";
import { FieldPath, Timestamp } from "firebase-admin/firestore";
import { photoRefSchema } from "@/lib/meals/types";
import { HttpError } from "@/lib/server/auth";
import { accountPath } from "./admin";
import { checkedAttachedPhotoAsset } from "./meals";
import { photoAssetRef } from "./photo-assets";
import { runPhotoAssetScanBatch } from "./photo-scanner";

const cursorPath = "kcalcuePhotoAttachedTombstones/current";

export type AttachedTombstoneResult =
  "deleting" | "meal_not_deleted" | "not_attached";

// A rollback/old writer can leave an attached asset after its meal was
// tombstoned. Re-read both documents in one transaction before admitting it
// to the existing exact-generation cleanup queue. Never infer deletion from
// an absent meal or a stale collection-group query result.
export async function reconcileAttachedPhotoTombstone(
  db: Firestore,
  uid: string,
  uploadId: string
): Promise<AttachedTombstoneResult> {
  const ref = photoAssetRef(db, uid, uploadId);
  return db.runTransaction(async (tx) => {
    const snapshot = await tx.get(ref);
    if (!snapshot.exists) return "not_attached";
    const data = snapshot.data();
    if (data?.state !== "attached") return "not_attached";
    const photoRef = photoRefSchema.safeParse({
      attachmentId: uploadId,
      generation: data.generation,
      contentType: "image/jpeg",
      width: data.width,
      height: data.height,
      byteSize: data.byteSize,
    });
    if (!photoRef.success || typeof data.mealId !== "string")
      throw new HttpError(503, "photo_registry_corrupt");
    try {
      checkedAttachedPhotoAsset(data, uid, data.mealId, photoRef.data);
    } catch {
      throw new HttpError(503, "photo_registry_corrupt");
    }
    const meal = await tx.get(
      db.doc(`${accountPath(uid)}/meals/${data.mealId}`)
    );
    if (meal.data()?.deleted !== true) return "meal_not_deleted";
    tx.update(ref, { state: "deleting", updatedAt: Timestamp.now() });
    return "deleting";
  });
}

export interface AttachedTombstoneBatchResult {
  scanned: number;
  wrapped: boolean;
  cursor: string | null;
  outcomes: Array<{
    path: string;
    result: AttachedTombstoneResult | "invalid_path" | "error";
    code?: string;
  }>;
}

// Bounded pass over attached assets whose meal is tombstoned.
export async function runAttachedPhotoTombstoneBatch(
  db: Firestore,
  maxItems = 5
): Promise<AttachedTombstoneBatchResult> {
  return runPhotoAssetScanBatch<AttachedTombstoneResult>({
    db,
    cursorPath,
    query: db
      .collectionGroup("photoAssets")
      .where("state", "==", "attached")
      .orderBy(FieldPath.documentId()),
    maxItems,
    invalidBatchCode: "invalid_photo_tombstone_batch",
    cursorCorruptCode: "photo_tombstone_cursor_corrupt",
    cursorConflictCode: "photo_tombstone_cursor_conflict",
    processItem: (uid, uploadId) =>
      reconcileAttachedPhotoTombstone(db, uid, uploadId),
  });
}
