
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const BUCKETS = ["product-images", "store-covers"] as const;
const PAGE_SIZE = 1000;
const DELETE_BATCH_SIZE = 100;
const LEASE_RENEW_INTERVAL_MS = 4 * 60 * 1000;

type AdminClient = ReturnType<typeof createClient>;

type OperationState = {
  operationId: string;
  traderId: string;
  adminId: string;
  leaseToken: string;
  generation: number;
  status: string;
  storeIds: string[];
  filesDiscovered: string[];
  filesDeleted: string[];
  storesExpected: number;
  storesDeleted: string[];
  authDeleted: boolean;

  // True once the Auth account has been verified as absent.
  // Post-auth recovery must never renew through profiles.
  authGone: boolean;

  lastLeaseRenewal: number;
};

type FileEntry = {
  bucket: string;
  path: string;
  key: string;
};

type Json = Record<string, unknown>;

class SafeError extends Error {
  statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = "SafeError";
    this.statusCode = statusCode;
  }
}

function response(body: Json, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json",
    },
  });
}

function asObject(value: unknown): Json {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return value as Json;
}

function rpcObject(value: unknown): Json {
  return Array.isArray(value)
    ? asObject(value[0])
    : asObject(value);
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];

  return [...new Set(
    value.filter(
      (item): item is string =>
        typeof item === "string" && item.length > 0,
    ),
  )];
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)].sort();
}

function mergeStrings(...arrays: string[][]): string[] {
  return uniqueStrings(arrays.flat());
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      .test(value);
}

function makeFileKey(bucket: string, path: string): string {
  return `${bucket}:${path}`;
}

function parseFileKey(key: string): FileEntry {
  const separator = key.indexOf(":");

  if (separator <= 0 || separator === key.length - 1) {
    throw new SafeError("Invalid Storage file reference", 500);
  }

  const bucket = key.slice(0, separator);
  const path = key.slice(separator + 1);

  if (!BUCKETS.includes(bucket as typeof BUCKETS[number])) {
    throw new SafeError("Unknown Storage bucket in operation record", 500);
  }

  if (
    path.startsWith("/") ||
    path.split("/").includes("..") ||
    path.length === 0
  ) {
    throw new SafeError("Unsafe Storage path in operation record", 500);
  }

  return { bucket, path, key };
}

function isAuthUserMissing(error: unknown): boolean {
  const e = asObject(error);
  const message = String(e.message ?? "").trim().toLowerCase();
  const code = String(e.code ?? "").trim().toLowerCase();
  const status = Number(e.status ?? e.statusCode ?? 0);

  return (
    code === "user_not_found" ||
    status === 404 ||
    message === "user not found" ||
    message === "user does not exist"
  );
}

function assertOperationState(state: OperationState): void {
  if (!isUuid(state.operationId) || !isUuid(state.traderId) ||
      !isUuid(state.adminId) || !isUuid(state.leaseToken)) {
    throw new SafeError("Invalid deletion operation identifiers", 500);
  }

  if (!Number.isSafeInteger(state.generation) || state.generation <= 0) {
    throw new SafeError("Invalid execution generation", 500);
  }

  if (
    !Number.isInteger(state.storesExpected) ||
    state.storesExpected < 0 ||
    state.storesExpected !== state.storeIds.length
  ) {
    throw new SafeError("Store plan does not match its expected count", 500);
  }

  if (!state.storeIds.every(isUuid) ||
      !state.storesDeleted.every(isUuid)) {
    throw new SafeError("Invalid store IDs in operation record", 500);
  }

  if (!state.storesDeleted.every((id) => state.storeIds.includes(id))) {
    throw new SafeError("Deleted store list contains an unplanned store", 500);
  }

  for (const key of [
    ...state.filesDiscovered,
    ...state.filesDeleted,
  ]) {
    parseFileKey(key);
  }

  if (!state.filesDeleted.every((key) => state.filesDiscovered.includes(key))) {
    throw new SafeError("Deleted file list contains an undiscovered file", 500);
  }
}

async function guardExecution(
  admin: AdminClient,
  state: OperationState,
): Promise<void> {
  const { data, error } = await admin.rpc(
    "guard_trader_deletion_execution",
    {
      p_operation_id: state.operationId,
      p_lease_token: state.leaseToken,
      p_execution_generation: state.generation,
    },
  );

  if (error) {
    throw new SafeError(
      `Execution guard rejected the operation: ${error.message}`,
      409,
    );
  }

  const result = rpcObject(data);

  if (result.success !== true) {
    throw new SafeError("Execution guard did not confirm the lease", 409);
  }
}

async function renewLease(
  admin: AdminClient,
  state: OperationState,
): Promise<void> {
  if (state.authGone) {
    throw new SafeError(
      "Lease renewal through trader profile is forbidden after Auth deletion.",
      409,
    );
  }

  const { data, error } = await admin.rpc(
    "renew_trader_deletion_lease",
    {
      p_trader_id: state.traderId,
      p_admin_id: state.adminId,
      p_lease_token: state.leaseToken,
    },
  );

  if (error) {
    throw new SafeError(
      `Could not renew deletion lease: ${error.message}`,
      409,
    );
  }

  const result = rpcObject(data);

  if (result.success !== true) {
    throw new SafeError("Lease renewal was not confirmed", 409);
  }

  state.lastLeaseRenewal = Date.now();
}

async function ensureLeaseFresh(
  admin: AdminClient,
  state: OperationState,
): Promise<void> {
  if (!state.authGone) {
    if (
      Date.now() - state.lastLeaseRenewal >=
      LEASE_RENEW_INTERVAL_MS
    ) {
      await renewLease(admin, state);
    }
  }

  // This guard checks the operation token, generation and DB lease.
  // It does not depend on the trader profile.
  await guardExecution(admin, state);
}

async function saveProgress(
  admin: AdminClient,
  state: OperationState,
  status: string,
  lastError: string | null = null,
): Promise<void> {
  assertOperationState(state);

  const discovered = uniqueStrings(state.filesDiscovered);
  const deletedFiles = uniqueStrings(state.filesDeleted);
  const plannedStores = uniqueStrings(state.storeIds);
  const deletedStores = uniqueStrings(state.storesDeleted);

  const { data, error } = await admin.rpc(
    "update_trader_deletion_progress_v2",
    {
      p_operation_id: state.operationId,
      p_lease_token: state.leaseToken,
      p_execution_generation: state.generation,
      p_status: status,
      p_files_discovered: discovered.length,
      p_discovered_file_paths: discovered,
      p_files_deleted: deletedFiles.length,
      p_stores_expected: state.storesExpected,
      p_planned_store_ids: plannedStores,
      p_stores_deleted: deletedStores.length,
      p_deleted_file_paths: deletedFiles,
      p_deleted_store_ids: deletedStores,
      p_auth_deleted: state.authDeleted,
      p_last_error: lastError,
    },
  );

  if (error) {
    throw new SafeError(
      `Could not save deletion progress: ${error.message}`,
      409,
    );
  }

  const result = rpcObject(data);

  if (result.success !== true) {
    throw new SafeError("Progress update was not confirmed", 409);
  }

  state.status = status;
}

async function collectStoreFiles(
  admin: AdminClient,
  bucket: string,
  storeId: string,
  heartbeat: () => Promise<void>,
): Promise<FileEntry[]> {
  const found: FileEntry[] = [];
  const pendingFolders = [storeId];
  const visitedFolders = new Set<string>();

  while (pendingFolders.length > 0) {
    const currentFolder = pendingFolders.shift()!;

    if (visitedFolders.has(currentFolder)) continue;
    visitedFolders.add(currentFolder);

    let offset = 0;

    while (true) {
      await heartbeat();

      const { data, error } = await admin.storage
        .from(bucket)
        .list(currentFolder, {
          limit: PAGE_SIZE,
          offset,
          sortBy: { column: "name", order: "asc" },
        });

      if (error) {
        throw new SafeError(
          `Storage inventory failed for ${bucket}/${currentFolder}: ${error.message}`,
          502,
        );
      }

      const entries = data ?? [];

      for (const entry of entries) {
        if (!entry.name || entry.name === "." || entry.name === "..") {
          continue;
        }

        const fullPath = `${currentFolder}/${entry.name}`;

        const isFolder =
          entry.id == null &&
          entry.metadata == null;

        if (isFolder) {
          pendingFolders.push(fullPath);
        } else {
          found.push({
            bucket,
            path: fullPath,
            key: makeFileKey(bucket, fullPath),
          });
        }
      }

      if (entries.length < PAGE_SIZE) break;
      offset += PAGE_SIZE;
    }
  }

  return found;
}

async function collectAllTraderFiles(
  admin: AdminClient,
  state: OperationState,
): Promise<FileEntry[]> {
  const all: FileEntry[] = [];
  const seen = new Set<string>();

  const heartbeat = () => ensureLeaseFresh(admin, state);

  for (const storeId of state.storeIds) {
    for (const bucket of BUCKETS) {
      const files = await collectStoreFiles(
        admin,
        bucket,
        storeId,
        heartbeat,
      );

      for (const file of files) {
        if (!seen.has(file.key)) {
          seen.add(file.key);
          all.push(file);
        }
      }
    }
  }

  return all.sort((a, b) => a.key.localeCompare(b.key));
}

async function deleteFileBatch(
  admin: AdminClient,
  state: OperationState,
  keys: string[],
): Promise<void> {
  const grouped = new Map<string, string[]>();

  for (const key of keys) {
    const file = parseFileKey(key);
    const paths = grouped.get(file.bucket) ?? [];
    paths.push(file.path);
    grouped.set(file.bucket, paths);
  }

  for (const [bucket, paths] of grouped.entries()) {
    for (
      let index = 0;
      index < paths.length;
      index += DELETE_BATCH_SIZE
    ) {
      const batch = paths.slice(index, index + DELETE_BATCH_SIZE);

      await ensureLeaseFresh(admin, state);

      const { error } = await admin.storage
        .from(bucket)
        .remove(batch);

      if (error) {
        throw new SafeError(
          `Storage deletion failed in ${bucket}: ${error.message}`,
          502,
        );
      }

      // Re-listing below is the authority for confirming deletion.
      await guardExecution(admin, state);

      const current = await collectStoreFilesForPaths(
        admin,
        state,
        bucket,
        batch,
      );

      const stillPresent = new Set(current.map((file) => file.path));

      const removedKeys = batch
        .filter((path) => !stillPresent.has(path))
        .map((path) => makeFileKey(bucket, path));

      state.filesDeleted = mergeStrings(
        state.filesDeleted,
        removedKeys,
      );

      await saveProgress(admin, state, state.status);

      if (stillPresent.size > 0) {
        throw new SafeError(
          `${stillPresent.size} file(s) remain after a Storage deletion batch.`,
          409,
        );
      }
    }
  }
}

async function collectStoreFilesForPaths(
  admin: AdminClient,
  state: OperationState,
  bucket: string,
  paths: string[],
): Promise<FileEntry[]> {
  const existing: FileEntry[] = [];

  // Verify exact paths using Storage list results for their parent folders.
  const byFolder = new Map<string, string[]>();

  for (const path of paths) {
    const slash = path.lastIndexOf("/");
    const folder = slash >= 0 ? path.slice(0, slash) : "";
    const name = slash >= 0 ? path.slice(slash + 1) : path;
    const names = byFolder.get(folder) ?? [];
    names.push(name);
    byFolder.set(folder, names);
  }

  for (const [folder, names] of byFolder.entries()) {
    await ensureLeaseFresh(admin, state);

    const { data, error } = await admin.storage
      .from(bucket)
      .list(folder, {
        limit: PAGE_SIZE,
        search: undefined,
      });

    if (error) {
      throw new SafeError(
        `Could not verify Storage deletion in ${bucket}/${folder}: ${error.message}`,
        502,
      );
    }

    const remainingNames = new Set(
      (data ?? [])
        .filter((entry) => entry.id != null || entry.metadata != null)
        .map((entry) => entry.name),
    );

    for (const name of names) {
      if (remainingNames.has(name)) {
        const path = folder ? `${folder}/${name}` : name;
        existing.push({
          bucket,
          path,
          key: makeFileKey(bucket, path),
        });
      }
    }
  }

  return existing;
}

async function reconcileAndDeleteFiles(
  admin: AdminClient,
  state: OperationState,
  phase: "deleting_storage" | "verifying_storage",
): Promise<void> {
  const actualFiles = await collectAllTraderFiles(admin, state);
  const actualKeys = actualFiles.map((file) => file.key);

  state.filesDiscovered = mergeStrings(
    state.filesDiscovered,
    actualKeys,
  );

  const actualSet = new Set(actualKeys);

  // Reconcile a previous remove request whose response may have been lost.
  state.filesDeleted = mergeStrings(
    state.filesDeleted,
    state.filesDiscovered.filter((key) => !actualSet.has(key)),
  );

  await saveProgress(admin, state, phase);

  const remaining = actualKeys.filter(
    (key) => !state.filesDeleted.includes(key),
  );

  if (remaining.length > 0) {
    await deleteFileBatch(admin, state, remaining);
  }

  const finalInventory = await collectAllTraderFiles(admin, state);

  if (finalInventory.length > 0) {
    state.filesDiscovered = mergeStrings(
      state.filesDiscovered,
      finalInventory.map((file) => file.key),
    );

    await saveProgress(admin, state, phase);

    throw new SafeError(
      `Storage still contains ${finalInventory.length} file(s). Operation remains resumable.`,
      409,
    );
  }

  state.filesDeleted = mergeStrings(
    state.filesDeleted,
    state.filesDiscovered,
  );

  await saveProgress(admin, state, phase);
}

async function verifyStores(
  admin: AdminClient,
  state: OperationState,
): Promise<string[]> {
  if (state.storeIds.length === 0) return [];

  const { data, error } = await admin
    .from("stores")
    .select("id, owner_user_id")
    .in("id", state.storeIds);

  if (error) {
    throw new SafeError(
      `Could not verify trader stores: ${error.message}`,
      502,
    );
  }

  const rows = data ?? [];

  for (const row of rows) {
    if (row.owner_user_id !== state.traderId) {
      throw new SafeError(
        `Store ${row.id} no longer belongs to the expected trader.`,
        409,
      );
    }
  }

  return rows.map((row) => row.id as string);
}

async function deleteStores(
  admin: AdminClient,
  state: OperationState,
): Promise<void> {
  const existing = await verifyStores(admin, state);
  const existingSet = new Set(existing);

  state.storesDeleted = mergeStrings(
    state.storesDeleted,
    state.storeIds.filter((id) => !existingSet.has(id)),
  );

  await saveProgress(admin, state, "deleting_stores");

  for (
    let index = 0;
    index < existing.length;
    index += DELETE_BATCH_SIZE
  ) {
    const batch = existing.slice(index, index + DELETE_BATCH_SIZE);

    await ensureLeaseFresh(admin, state);

    const { error } = await admin
      .from("stores")
      .delete()
      .eq("owner_user_id", state.traderId)
      .in("id", batch);

    if (error) {
      throw new SafeError(
        `Store deletion failed: ${error.message}`,
        502,
      );
    }

    await guardExecution(admin, state);

    const stillExisting = await verifyStores(admin, state);
    const stillSet = new Set(stillExisting);

    state.storesDeleted = mergeStrings(
      state.storesDeleted,
      state.storeIds.filter((id) => !stillSet.has(id)),
    );

    await saveProgress(admin, state, "deleting_stores");
  }

  const remaining = await verifyStores(admin, state);

  if (remaining.length > 0) {
    throw new SafeError(
      `${remaining.length} store(s) still exist. Operation remains resumable.`,
      409,
    );
  }

  state.storesDeleted = uniqueStrings(state.storeIds);
  await saveProgress(admin, state, "deleting_stores");
}

async function getAuthUser(
  admin: AdminClient,
  traderId: string,
): Promise<{ exists: boolean }> {
  const { data, error } = await admin.auth.admin.getUserById(traderId);

  if (!error && data?.user) {
    return { exists: true };
  }

  if (error && isAuthUserMissing(error)) {
    return { exists: false };
  }

  if (error) {
    throw new SafeError(
      `Could not verify trader Auth account: ${error.message}`,
      502,
    );
  }

  return { exists: Boolean(data?.user) };
}

async function releaseLeaseIfSafe(
  admin: AdminClient,
  state: OperationState,
): Promise<void> {
  try {
    const auth = await getAuthUser(admin, state.traderId);
    if (!auth.exists) return;

    const { error } = await admin.rpc(
      "release_trader_deletion_lease",
      {
        p_trader_id: state.traderId,
        p_admin_id: state.adminId,
        p_lease_token: state.leaseToken,
      },
    );

    if (error) {
      console.error("Lease release failed:", error.message);
    }
  } catch (error) {
    console.error("Lease release verification failed:", error);
  }
}

function buildState(
  result: Json,
  traderId: string,
  adminId: string,
  leaseToken: string,
  fallbackGeneration = 1,
): OperationState {
  const operationId = result.operation_id;
  const rawGeneration = result.execution_generation;
  const generation = rawGeneration == null
    ? fallbackGeneration
    : Number(rawGeneration);

  const storeIds = asStringArray(
    result.planned_store_ids ?? result.store_ids,
  );

  const filesDiscovered = asStringArray(
    result.discovered_file_paths,
  );

  const filesDeleted = asStringArray(
    result.deleted_file_paths,
  );

  const storesDeleted = asStringArray(
    result.deleted_store_ids,
  );

  const storesExpected = Number(
    result.stores_expected ?? result.stores_count ?? storeIds.length,
  );

  if (typeof operationId !== "string" || !isUuid(operationId)) {
    throw new SafeError("Deletion operation ID is missing or invalid", 500);
  }

  const state: OperationState = {
    operationId,
    traderId,
    adminId,
    leaseToken,
    generation,
    status: String(result.status ?? "preparing"),
    storeIds,
    filesDiscovered,
    filesDeleted,
    storesExpected,
    storesDeleted,
    authDeleted: result.auth_deleted === true,
    authGone: false,
    lastLeaseRenewal: Date.now(),
  };

  assertOperationState(state);
  return state;
}

async function findLatestOperation(
  admin: AdminClient,
  traderId: string,
): Promise<Json | null> {
  const { data, error } = await admin
    .from("trader_deletion_operations")
    .select("*")
    .eq("trader_id", traderId)
    .order("started_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    throw new SafeError(
      `Could not inspect deletion operation: ${error.message}`,
      502,
    );
  }

  return data ? asObject(data) : null;
}

async function startOrResume(
  admin: AdminClient,
  traderId: string,
  adminId: string,
  leaseToken: string,
  profileExists: boolean,
  authExists: boolean,
): Promise<OperationState | Json> {
  if (!profileExists && authExists) {
    throw new SafeError(
      "Trader profile is missing while the Auth account still exists. Automatic deletion is unsafe.",
      409,
    );
  }

  if (!authExists) {
    const { data, error } = await admin.rpc(
      "resume_trader_deletion_after_auth",
      {
        p_trader_id: traderId,
        p_admin_id: adminId,
        p_lease_token: leaseToken,
      },
    );

    if (error) {
      const latest = await findLatestOperation(admin, traderId);

      if (
        latest?.status === "completed" &&
        latest?.auth_deleted === true
      ) {
        return {
          success: true,
          already_completed: true,
          operation_id: latest.id,
        };
      }

      throw new SafeError(
        `Post-auth recovery could not resume: ${error.message}`,
        409,
      );
    }

    const result = rpcObject(data);

    if (result.success !== true || result.found !== true) {
      const latest = await findLatestOperation(admin, traderId);

      if (
        latest?.status === "completed" &&
        latest?.auth_deleted === true
      ) {
        return {
          success: true,
          already_completed: true,
          operation_id: latest.id,
        };
      }

      throw new SafeError(
        "No resumable post-auth deletion operation was found",
        409,
      );
    }

    const state = buildState(
      result,
      traderId,
      adminId,
      leaseToken,
    );

    state.authGone = true;
    return state;
  }

  const { data: profile, error: profileError } = await admin
    .from("profiles")
    .select("id, role, deletion_pending")
    .eq("id", traderId)
    .maybeSingle();

  if (profileError) {
    throw new SafeError(
      `Could not read trader profile: ${profileError.message}`,
      502,
    );
  }

  if (!profile || profile.role !== "trader") {
    throw new SafeError("Trader profile is missing or invalid", 409);
  }

  if (profile.deletion_pending === true) {
    const { data, error } = await admin.rpc(
      "resume_trader_deletion_operation",
      {
        p_trader_id: traderId,
        p_admin_id: adminId,
        p_lease_token: leaseToken,
      },
    );

    if (error) {
      throw new SafeError(
        `Deletion operation could not be resumed: ${error.message}`,
        409,
      );
    }

    const result = rpcObject(data);

    if (result.success !== true || result.found !== true) {
      throw new SafeError(
        "Trader is marked for deletion but no active operation was found. Automatic restart was stopped.",
        409,
      );
    }

    return buildState(
      result,
      traderId,
      adminId,
      leaseToken,
    );
  }

  const { data, error } = await admin.rpc(
    "prepare_trader_deletion",
    {
      p_trader_id: traderId,
      p_admin_id: adminId,
      p_lease_token: leaseToken,
    },
  );

  if (error) {
    throw new SafeError(
      `Could not prepare trader deletion: ${error.message}`,
      409,
    );
  }

  const result = rpcObject(data);

  // Validate required fields rather than assuming a success property exists.
  if (!result.operation_id) {
    throw new SafeError(
      "Preparation did not return a deletion operation ID",
      500,
    );
  }

  result.status = "preparing";
  result.execution_generation = 1;

  return buildState(
    result,
    traderId,
    adminId,
    leaseToken,
    1,
  );
}

async function runDeletion(
  admin: AdminClient,
  state: OperationState,
): Promise<Json> {
  // On recovery in deleting_auth, determine whether Auth has already
  // disappeared. If so, all subsequent heartbeats must be guard-only.
  if (state.status === "deleting_auth") {
    const authStatus = await getAuthUser(admin, state.traderId);
    state.authGone = !authStatus.exists;
  }

  await ensureLeaseFresh(admin, state);

  if (state.status === "preparing") {
    await saveProgress(admin, state, "inventorying_storage");
  }

  if (
    state.status === "inventorying_storage" ||
    state.status === "deleting_storage"
  ) {
    const inventory = await collectAllTraderFiles(admin, state);

    state.filesDiscovered = mergeStrings(
      state.filesDiscovered,
      inventory.map((file) => file.key),
    );

    const actualSet = new Set(inventory.map((file) => file.key));

    state.filesDeleted = mergeStrings(
      state.filesDeleted,
      state.filesDiscovered.filter((key) => !actualSet.has(key)),
    );

    // Do not move backwards from deleting_storage to inventorying_storage.
    if (state.status === "inventorying_storage") {
      await saveProgress(admin, state, "inventorying_storage");
      await saveProgress(admin, state, "deleting_storage");
    } else {
      await saveProgress(admin, state, "deleting_storage");
    }

    await reconcileAndDeleteFiles(
      admin,
      state,
      "deleting_storage",
    );

    await saveProgress(admin, state, "verifying_storage");
  }

  if (state.status === "verifying_storage") {
    await reconcileAndDeleteFiles(
      admin,
      state,
      "verifying_storage",
    );

    const finalInventory = await collectAllTraderFiles(admin, state);

    if (finalInventory.length !== 0) {
      throw new SafeError(
        "Storage verification failed; files remain.",
        409,
      );
    }

    await saveProgress(admin, state, "deleting_stores");
  }

  if (state.status === "deleting_stores") {
    const inventory = await collectAllTraderFiles(admin, state);

    if (inventory.length > 0) {
      throw new SafeError(
        "Storage is no longer empty. Store deletion was stopped.",
        409,
      );
    }

    await deleteStores(admin, state);
    await saveProgress(admin, state, "deleting_auth");
  }

  if (state.status === "deleting_auth") {
    await ensureLeaseFresh(admin, state);

    const remainingFiles = await collectAllTraderFiles(admin, state);

    if (remainingFiles.length > 0) {
      throw new SafeError(
        "Storage contains files before Auth deletion. Auth deletion was stopped.",
        409,
      );
    }

    const remainingStores = await verifyStores(admin, state);

    if (remainingStores.length > 0) {
      throw new SafeError(
        "Stores still exist before Auth deletion. Auth deletion was stopped.",
        409,
      );
    }

    if (
      state.filesDeleted.length !== state.filesDiscovered.length ||
      state.storesDeleted.length !== state.storesExpected
    ) {
      throw new SafeError(
        "Deletion counters are incomplete. Auth deletion was stopped.",
        409,
      );
    }

    // Final lease and generation check immediately before Auth deletion.
    await ensureLeaseFresh(admin, state);

    const authBeforeDelete = await getAuthUser(admin, state.traderId);

    if (authBeforeDelete.exists) {
      const { error } = await admin.auth.admin.deleteUser(state.traderId);

      if (error && !isAuthUserMissing(error)) {
        throw new SafeError(
          `Auth deletion failed: ${error.message}`,
          502,
        );
      }
    }

    // Never infer success from the delete request response alone.
    const authAfterDelete = await getAuthUser(admin, state.traderId);

    if (authAfterDelete.exists) {
      throw new SafeError(
        "Auth account still exists after the deletion request.",
        502,
      );
    }

    // From this point onward, never renew using profiles.
    state.authGone = true;

    const { data: confirmed, error: confirmError } = await admin.rpc(
      "confirm_trader_auth_deletion",
      {
        p_operation_id: state.operationId,
        p_lease_token: state.leaseToken,
      },
    );

    if (confirmError) {
      throw new SafeError(
        `Auth was removed, but database confirmation failed. Post-auth recovery is required: ${confirmError.message}`,
        409,
      );
    }

    const confirmation = rpcObject(confirmed);

    if (
      confirmation.success !== true ||
      confirmation.auth_deleted !== true
    ) {
      throw new SafeError(
        "Auth deletion confirmation was not accepted by the database.",
        409,
      );
    }

    state.authDeleted = true;
    await saveProgress(admin, state, "completed");
  }

  if (state.status !== "completed") {
    throw new SafeError(
      `Deletion stopped in unexpected status: ${state.status}`,
      409,
    );
  }

  return {
    success: true,
    operation_id: state.operationId,
    trader_id: state.traderId,
    status: state.status,
    files_discovered: state.filesDiscovered.length,
    files_deleted: state.filesDeleted.length,
    stores_expected: state.storesExpected,
    stores_deleted: state.storesDeleted.length,
    auth_deleted: state.authDeleted,
    message: "Trader deletion completed and verified.",
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: CORS_HEADERS });
  }

  if (req.method !== "POST") {
    return response(
      { success: false, error: "Method not allowed" },
      405,
    );
  }

  let state: OperationState | null = null;
  let admin: AdminClient | null = null;
  let shouldReleaseLease = false;

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY");

    if (!supabaseUrl || !serviceRoleKey || !anonKey) {
      throw new SafeError("Server environment is not configured", 500);
    }

    const authorization = req.headers.get("Authorization");

    if (!authorization?.startsWith("Bearer ")) {
      throw new SafeError("Authentication is required", 401);
    }

    const userClient = createClient(supabaseUrl, anonKey, {
      global: {
        headers: { Authorization: authorization },
      },
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });

    admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });

    const {
      data: { user },
      error: userError,
    } = await userClient.auth.getUser();

    if (userError || !user) {
      throw new SafeError("Invalid or expired session", 401);
    }

    const { data: adminProfile, error: adminError } = await admin
      .from("profiles")
      .select("id, role, is_active")
      .eq("id", user.id)
      .maybeSingle();

    if (
      adminError ||
      !adminProfile ||
      adminProfile.role !== "admin" ||
      adminProfile.is_active !== true
    ) {
      throw new SafeError(
        "Active administrator access is required",
        403,
      );
    }

    const body = asObject(await req.json());
    const traderId = body.trader_id;

    if (!isUuid(traderId)) {
      throw new SafeError("A valid trader_id is required", 400);
    }

    const { data: traderProfile, error: traderProfileError } =
      await admin
        .from("profiles")
        .select("id, role")
        .eq("id", traderId)
        .maybeSingle();

    if (traderProfileError) {
      throw new SafeError(
        `Could not inspect trader profile: ${traderProfileError.message}`,
        502,
      );
    }

    const profileExists = Boolean(traderProfile);

    if (profileExists && traderProfile.role !== "trader") {
      throw new SafeError(
        "The requested account is not a trader",
        409,
      );
    }

    const authStatus = await getAuthUser(admin, traderId);
    const leaseToken = crypto.randomUUID();

    const prepared = await startOrResume(
      admin,
      traderId,
      user.id,
      leaseToken,
      profileExists,
      authStatus.exists,
    );

    if ("already_completed" in prepared) {
      return response(prepared);
    }

    state = prepared as OperationState;
    shouldReleaseLease = authStatus.exists;

    const result = await runDeletion(admin, state);

    shouldReleaseLease = false;
    return response(result);
  } catch (error) {
    const message = error instanceof Error
      ? error.message
      : "Unexpected deletion error";

    console.error("delete-trader error:", message);

    if (admin && state && shouldReleaseLease) {
      await releaseLeaseIfSafe(admin, state);
    }

    const statusCode = error instanceof SafeError
      ? error.statusCode
      : 500;

    return response(
      {
        success: false,
        error: message,
        resumable: Boolean(state),
        operation_id: state?.operationId ?? null,
        status: state?.status ?? null,
      },
      statusCode,
    );
  }
});
