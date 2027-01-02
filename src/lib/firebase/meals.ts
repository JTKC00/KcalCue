import type { Firestore } from "firebase-admin/firestore";
import { FieldPath, Timestamp } from "firebase-admin/firestore";
import { z } from "zod";
import {
  CURRENT_MEAL_SCHEMA_VERSION,
  JOURNAL_NOTE_MEAL_SCHEMA_VERSION,
  NULLABLE_PORTION_MEAL_SCHEMA_VERSION,
  photoRefSchema,
  type MealRecord,
  type PhotoAction,
  type PhotoRef,
} from "@/lib/meals/types";
import {
  isPortionAnchorConsistentWithDisplay,
  portionAnchorSchema,
  portionUnits,
  type PortionUnit,
} from "@/lib/domain/food-analysis";
import { accountPath } from "./admin";
import { HttpError } from "@/lib/server/auth";
import {
  resolveJournalNote,
  storedJournalNoteSchema,
} from "@/lib/meals/journal-note";
import {
  PHOTO_SCHEMA_VERSION,
  PHOTO_PIPELINE_VERSION,
  MAX_PHOTO_INPUT_BYTES,
  MAX_PHOTO_JPEG_BYTES,
  isPersistablePhotoGeneration,
  isValidPhotoBucketName,
  photoAssetRef,
  photoObjectKey,
  photoQuotaRefs,
  readPhotoQuota,
  type PhotoAsset,
} from "./photo-assets";

const createdAtSchema = z.iso.datetime();
const sha256Pattern = /^[a-f0-9]{64}$/;

function validAssetMetadata(data: FirebaseFirestore.DocumentData) {
  return (
    isValidPhotoBucketName(data.bucketName) &&
    data.pipelineVersion === PHOTO_PIPELINE_VERSION &&
    data.reservedBytes === MAX_PHOTO_JPEG_BYTES &&
    Number.isInteger(data.inputBytes) &&
    data.inputBytes >= 1 &&
    data.inputBytes <= MAX_PHOTO_INPUT_BYTES &&
    typeof data.inputSha256 === "string" &&
    sha256Pattern.test(data.inputSha256) &&
    typeof data.jpegSha256 === "string" &&
    sha256Pattern.test(data.jpegSha256) &&
    data.createdAt instanceof Timestamp &&
    data.updatedAt instanceof Timestamp &&
    data.expiresAt instanceof Timestamp
  );
}

function hasStoredPortionAnchor(items: unknown): boolean {
  return (
    Array.isArray(items) &&
    items.some(
      (item) =>
        item !== null &&
        typeof item === "object" &&
        "portionAnchor" in item &&
        (item as { portionAnchor?: unknown }).portionAnchor !== undefined
    )
  );
}

function hasValidStoredPortionAnchors(items: unknown): boolean {
  if (items === undefined) return true;
  if (!Array.isArray(items)) return false;
  for (const item of items) {
    if (!item || typeof item !== "object" || !("portionAnchor" in item))
      continue;
    const candidate = item as {
      unit?: unknown;
      portionMin?: unknown;
      portionMax?: unknown;
      originalPortionMin?: unknown;
      originalPortionMax?: unknown;
      portionAnchor?: unknown;
    };
    if (candidate.portionAnchor === undefined) continue;
    const parsedAnchor = portionAnchorSchema.safeParse(candidate.portionAnchor);
    if (!parsedAnchor.success) return false;
    if (
      typeof candidate.unit !== "string" ||
      !(portionUnits as readonly string[]).includes(candidate.unit) ||
      typeof candidate.portionMin !== "number" ||
      typeof candidate.portionMax !== "number"
    ) {
      return false;
    }
    const consistent = isPortionAnchorConsistentWithDisplay({
      unit: candidate.unit as PortionUnit,
      portionMin: candidate.portionMin,
      portionMax: candidate.portionMax,
      originalPortionMin:
        typeof candidate.originalPortionMin === "number"
          ? candidate.originalPortionMin
          : null,
      originalPortionMax:
        typeof candidate.originalPortionMax === "number"
          ? candidate.originalPortionMax
          : null,
      portionAnchor: parsedAnchor.data,
    });
    if (!consistent) return false;
  }
  return true;
}

export function assertWritableMealSchema(
  record:
    | {
        schemaVersion?: unknown;
        photoRef?: unknown;
        journalNote?: unknown;
        items?: unknown;
        originalItems?: unknown;
      }
    | undefined
) {
  const version = record?.schemaVersion;
  if (
    version === PHOTO_SCHEMA_VERSION ||
    version === NULLABLE_PORTION_MEAL_SCHEMA_VERSION ||
    version === JOURNAL_NOTE_MEAL_SCHEMA_VERSION ||
    version === CURRENT_MEAL_SCHEMA_VERSION
  ) {
    // Versions 4+ retain the explicit photo field after removal. Version 5
    // additionally protects nullable portions. Version 6 also protects the
    // journal note. Version 7 adds item-level portionAnchor so older writers
    // cannot silently strip it during rollback or stale-tab writes.
    if (
      !record ||
      !("photoRef" in record) ||
      (record.photoRef !== null &&
        !photoRefSchema.safeParse(record.photoRef).success)
    )
      throw new HttpError(409, "unsupported_schema");
    if (
      version === JOURNAL_NOTE_MEAL_SCHEMA_VERSION ||
      version === CURRENT_MEAL_SCHEMA_VERSION
    ) {
      if (
        !("journalNote" in record) ||
        !storedJournalNoteSchema.safeParse(record.journalNote).success
      )
        throw new HttpError(409, "unsupported_schema");
    } else if ("journalNote" in record) {
      throw new HttpError(409, "unsupported_schema");
    }
    if (version === CURRENT_MEAL_SCHEMA_VERSION) {
      if (
        !hasValidStoredPortionAnchors(record.items) ||
        !hasValidStoredPortionAnchors(record.originalItems)
      ) {
        throw new HttpError(409, "unsupported_schema");
      }
    } else if (
      hasStoredPortionAnchor(record.items) ||
      hasStoredPortionAnchor(record.originalItems)
    ) {
      throw new HttpError(409, "unsupported_schema");
    }
    return;
  }
  if (
    version !== undefined &&
    version !== 0 &&
    version !== 1 &&
    version !== 2 &&
    version !== 3
  )
    throw new HttpError(409, "unsupported_schema");
  if (
    record &&
    ("photoRef" in record ||
      "journalNote" in record ||
      hasStoredPortionAnchor(record.items) ||
      hasStoredPortionAnchor(record.originalItems))
  )
    throw new HttpError(409, "unsupported_schema");
}

export function checkedAttachedPhotoAsset(
  data: FirebaseFirestore.DocumentData | undefined,
  uid: string,
  mealId: string,
  ref: PhotoRef
): PhotoAsset {
  if (
    !data ||
    data.ownerUid !== uid ||
    data.mealId !== mealId ||
    data.uploadId !== ref.attachmentId ||
    data.objectKey !== photoObjectKey(uid, mealId, ref.attachmentId) ||
    data.state !== "attached" ||
    data.generation !== ref.generation ||
    data.width !== ref.width ||
    data.height !== ref.height ||
    data.byteSize !== ref.byteSize ||
    !validAssetMetadata(data)
  )
    throw new HttpError(503, "photo_registry_corrupt");
  return data as PhotoAsset;
}

function stagedPhoto(
  data: FirebaseFirestore.DocumentData | undefined,
  uid: string,
  mealId: string,
  uploadId: string
): { asset: PhotoAsset; ref: PhotoRef } {
  if (
    !data ||
    data.ownerUid !== uid ||
    data.mealId !== mealId ||
    data.uploadId !== uploadId ||
    data.objectKey !== photoObjectKey(uid, mealId, uploadId) ||
    data.state !== "staged" ||
    !(data.expiresAt instanceof Timestamp) ||
    data.expiresAt.toMillis() <= Date.now()
  )
    throw new HttpError(409, "photo_not_staged");
  if (!validAssetMetadata(data))
    throw new HttpError(503, "photo_registry_corrupt");
  if (
    typeof data.generation !== "string" ||
    !isPersistablePhotoGeneration(data.generation)
  )
    throw new HttpError(503, "photo_registry_corrupt");
  const parsed = photoRefSchema.safeParse({
    attachmentId: uploadId,
    generation: data.generation,
    contentType: "image/jpeg",
    width: data.width,
    height: data.height,
    byteSize: data.byteSize,
  });
  if (!parsed.success) throw new HttpError(503, "photo_registry_corrupt");
  return { asset: data as PhotoAsset, ref: parsed.data };
}

export function mealCollection(db: Firestore, uid: string) {
  return db.collection(`${accountPath(uid)}/meals`);
}
export async function listMeals(
  db: Firestore,
  uid: string
): Promise<MealRecord[]> {
  const snapshot = await mealCollection(db, uid)
    .where("deleted", "==", false)
    .get();
  return snapshot.docs.map((doc) => doc.data().record as MealRecord);
}
// One indexed, deterministic query per paged sync read. A full final page may
// require one empty continuation. Legacy and revisionless reads use listMeals.
export const MEAL_SYNC_PAGE_SIZE = 100;
export async function listMealPage(
  db: Firestore,
  uid: string,
  cursor?: string
): Promise<{ records: MealRecord[]; nextCursor?: string }> {
  let query = mealCollection(db, uid)
    .where("deleted", "==", false)
    .orderBy(FieldPath.documentId())
    .limit(MEAL_SYNC_PAGE_SIZE);
  if (cursor) query = query.startAfter(cursor);
  const snapshot = await query.get();
  const records = snapshot.docs.map((doc) => doc.data().record as MealRecord);
  const nextCursor =
    snapshot.size === MEAL_SYNC_PAGE_SIZE
      ? snapshot.docs.at(-1)?.id
      : undefined;
  return { records, ...(nextCursor ? { nextCursor } : {}) };
}
export async function previousMeal(db: Firestore, uid: string, id: string) {
  const snapshot = await mealCollection(db, uid).doc(id).get();
  return snapshot.data() as
    | {
        deleted: boolean;
        record?: MealRecord;
        version: number;
        mutationId: string;
      }
    | undefined;
}
export type CommitMealResult = {
  record: MealRecord;
  revision: string;
  previousRevision?: string;
};
export type DeleteMealResult = {
  revision: string;
  previousRevision?: string;
};
// The version comparison and write run in one transaction. An uncertain retry
// is acknowledged by mutation ID; tombstones prevent deleted meals resurfacing.
export async function commitMeal(
  db: Firestore,
  uid: string,
  record: Omit<MealRecord, "updatedAt">,
  expected: number,
  photoAction?: PhotoAction
): Promise<CommitMealResult> {
  // Release gate: this accepts only a previously staged server-owned asset.
  // There is deliberately no upload route or storage writer in this slice;
  // never enable uploads before durable object cleanup is operational.
  const ref = mealCollection(db, uid).doc(record.id);
  const accountRef = db.doc(accountPath(uid));
  return db.runTransaction(async (tx): Promise<CommitMealResult> => {
    const [mealSnap, accountSnap] = await Promise.all([
      tx.get(ref),
      tx.get(accountRef),
    ]);
    const previous = mealSnap.data();
    const currentRevision =
      (accountSnap.data()?.revision as string | undefined) ?? "empty";
    if (previous?.deleted) throw new HttpError(409, "conflict");
    if (previous?.mutationId === record.mutationId)
      return {
        record: previous.record as MealRecord,
        revision: currentRevision,
      };
    assertWritableMealSchema(previous?.record);
    if ((previous?.version ?? 0) !== expected)
      throw new HttpError(409, "conflict");
    const oldRef: PhotoRef | null = previous?.record?.photoRef ?? null;
    if (
      photoAction?.kind === "attach" &&
      oldRef?.attachmentId === photoAction.uploadId
    )
      throw new HttpError(409, "photo_already_attached");
    const oldAssetRef =
      oldRef && photoAction
        ? photoAssetRef(db, uid, oldRef.attachmentId)
        : null;
    const newAssetRef =
      photoAction?.kind === "attach"
        ? photoAssetRef(db, uid, photoAction.uploadId)
        : null;
    const quotas = newAssetRef ? photoQuotaRefs(db, uid) : null;
    // Firestore requires all reads before any write, including the account
    // quota and the replaced asset's durable cleanup state.
    const [oldSnap, newSnap, userQuotaSnap, projectQuotaSnap] =
      await Promise.all([
        oldAssetRef ? tx.get(oldAssetRef) : Promise.resolve(null),
        newAssetRef ? tx.get(newAssetRef) : Promise.resolve(null),
        quotas ? tx.get(quotas.user) : Promise.resolve(null),
        quotas ? tx.get(quotas.project) : Promise.resolve(null),
      ]);
    const oldAsset =
      oldRef && oldSnap
        ? checkedAttachedPhotoAsset(oldSnap.data(), uid, record.id, oldRef)
        : null;
    const staged =
      photoAction?.kind === "attach" && newSnap
        ? stagedPhoto(newSnap.data(), uid, record.id, photoAction.uploadId)
        : null;
    let nextPhotoRef: PhotoRef | null = oldRef;
    if (photoAction?.kind === "remove") nextPhotoRef = null;
    if (staged) nextPhotoRef = staged.ref;
    const userQuota = staged ? readPhotoQuota(userQuotaSnap?.data()) : null;
    const projectQuota = staged
      ? readPhotoQuota(projectQuotaSnap?.data())
      : null;
    if (
      staged &&
      (!userQuota ||
        !projectQuota ||
        userQuota.pendingCount < 1 ||
        projectQuota.pendingCount < 1)
    )
      throw new HttpError(503, "photo_quota_corrupt");
    const now = new Date().toISOString();
    const previousCreatedAt = createdAtSchema.safeParse(
      previous?.record?.createdAt
    );
    // Only the registry may supply a photo reference; callers cannot smuggle
    // a path, generation, or metadata through a meal record object.
    const { photoRef: _clientPhotoRef, ...mealFields } = record;
    void _clientPhotoRef;
    const saved: MealRecord = {
      ...mealFields,
      schemaVersion: CURRENT_MEAL_SCHEMA_VERSION,
      photoRef: nextPhotoRef,
      journalNote: resolveJournalNote(
        record.journalNote,
        previous?.record?.journalNote
      ),
      // A legacy record's first cloud write cannot be reconstructed from its
      // last edit or client meal date. Only new documents receive a timestamp.
      createdAt: previous
        ? previousCreatedAt.success
          ? previousCreatedAt.data
          : null
        : now,
      updatedAt: now,
    };
    if (oldAsset && oldAssetRef)
      tx.set(oldAssetRef, {
        ...oldAsset,
        state: "deleting",
        updatedAt: Timestamp.now(),
      });
    if (staged && newAssetRef && quotas && userQuota && projectQuota) {
      tx.set(newAssetRef, {
        ...staged.asset,
        state: "attached",
        updatedAt: Timestamp.now(),
      });
      tx.set(quotas.user, {
        ...userQuota,
        pendingCount: userQuota.pendingCount - 1,
      });
      tx.set(quotas.project, {
        ...projectQuota,
        pendingCount: projectQuota.pendingCount - 1,
      });
    }
    tx.set(
      ref,
      JSON.parse(
        JSON.stringify({
          deleted: false,
          version: record.version,
          mutationId: record.mutationId,
          record: saved,
        })
      )
    );
    const revision = crypto.randomUUID();
    tx.set(accountRef, { revision }, { merge: true });
    return { record: saved, revision, previousRevision: currentRevision };
  });
}
export async function deleteMeal(
  db: Firestore,
  uid: string,
  id: string,
  expected: number,
  mutationId: string
): Promise<DeleteMealResult> {
  const ref = mealCollection(db, uid).doc(id);
  const accountRef = db.doc(accountPath(uid));
  return db.runTransaction(async (tx): Promise<DeleteMealResult> => {
    const [mealSnap, accountSnap] = await Promise.all([
      tx.get(ref),
      tx.get(accountRef),
    ]);
    const previous = mealSnap.data();
    const currentRevision =
      (accountSnap.data()?.revision as string | undefined) ?? "empty";
    if (previous?.deleted) {
      // Another tab may have deleted the same version with a different
      // mutation ID. The requested end state is already durable; acknowledge
      // it without advancing the account revision again. Keep older versions
      // conflicting so a stale delete cannot bypass an intervening edit.
      if (
        previous.mutationId === mutationId ||
        previous.version === expected + 1
      )
        return { revision: currentRevision };
      throw new HttpError(409, "conflict");
    }
    // A version-zero DELETE must not create a tombstone for an ID that was
    // never saved. Only an existing meal can authorize persistent cleanup.
    if (!previous) throw new HttpError(409, "conflict");
    if ((previous?.version ?? 0) !== expected)
      throw new HttpError(409, "conflict");
    // A newer writer may attach resources that this version cannot clean up.
    // Reject its record rather than tombstoning the meal without its lifecycle work.
    assertWritableMealSchema(previous?.record);
    const oldRef: PhotoRef | null = previous?.record?.photoRef ?? null;
    const oldAssetRef = oldRef
      ? photoAssetRef(db, uid, oldRef.attachmentId)
      : null;
    const oldSnap = oldAssetRef ? await tx.get(oldAssetRef) : null;
    const oldAsset =
      oldRef && oldSnap
        ? checkedAttachedPhotoAsset(oldSnap.data(), uid, id, oldRef)
        : null;
    if (oldAsset && oldAssetRef)
      tx.set(oldAssetRef, {
        ...oldAsset,
        state: "deleting",
        updatedAt: Timestamp.now(),
      });
    tx.set(ref, { deleted: true, version: expected + 1, mutationId });
    const revision = crypto.randomUUID();
    tx.set(accountRef, { revision }, { merge: true });
    return { revision, previousRevision: currentRevision };
  });
}
