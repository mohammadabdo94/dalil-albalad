
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const BUCKETS = ["product-images", "store-covers"];
const PAGE_SIZE = 1000;
const DELETE_BATCH_SIZE = 100;

type StorageFile = {
  bucket: string;
  path: string;
};

type DeletionProgress = {
  phase: string;
  filesDiscovered: number;
  filesDeleted: number;
  storesExpected: number;
  storesDeleted: number;
  authDeleted: boolean;
};

function respond(
  status: number,
  body: Record<string, unknown>,
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
    },
  });
}

function progressDetails(progress: DeletionProgress) {
  return {
    phase: progress.phase,
    files_discovered: progress.filesDiscovered,
    files_deleted: progress.filesDeleted,
    stores_expected: progress.storesExpected,
    stores_deleted: progress.storesDeleted,
    auth_deleted: progress.authDeleted,
  };
}

function isAuthUserNotFound(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }

  return (error as { code?: string }).code === "user_not_found";
}

async function renewLease(
  adminClient: ReturnType<typeof createClient>,
  traderId: string,
  adminId: string,
  leaseToken: string,
) {
  const { data, error } = await adminClient.rpc(
    "renew_trader_deletion_lease",
    {
      p_trader_id: traderId,
      p_admin_id: adminId,
      p_lease_token: leaseToken,
    },
  );

  if (error || !data?.success) {
    throw new Error(
      `Could not renew deletion lease: ${
        error?.message || "Unknown error"
      }`,
    );
  }
}

async function releaseLease(
  adminClient: ReturnType<typeof createClient>,
  traderId: string,
  adminId: string,
  leaseToken: string,
) {
  const { data, error } = await adminClient.rpc(
    "release_trader_deletion_lease",
    {
      p_trader_id: traderId,
      p_admin_id: adminId,
      p_lease_token: leaseToken,
    },
  );

  if (error || !data?.success) {
    throw new Error(
      `Could not release deletion lease: ${
        error?.message || "Unknown error"
      }`,
    );
  }
}

async function collectStoreFiles(
  adminClient: ReturnType<typeof createClient>,
  bucket: string,
  storeId: string,
  ensureLease: () => Promise<void>,
): Promise<StorageFile[]> {
  const files: StorageFile[] = [];
  const seenFiles = new Set<string>();

  let cursor: string | undefined;

  while (true) {
    await ensureLease();

    const { data, error } = await adminClient.storage
      .from(bucket)
      .listV2({
        prefix: `${storeId}/`,
        limit: PAGE_SIZE,
        with_delimiter: false,
        ...(cursor ? { cursor } : {}),
      });

    if (error) {
      throw new Error(
        `Storage listing failed in ${bucket}/${storeId}: ${error.message}`,
      );
    }

    if (!data) {
      throw new Error(
        `Storage listing returned no data in ${bucket}/${storeId}`,
      );
    }

    for (const entry of data.objects ?? []) {
      if (
        typeof entry.name !== "string" ||
        !entry.name.startsWith(`${storeId}/`)
      ) {
        throw new Error(
          `Unexpected Storage path returned in ${bucket}: ${String(entry.name)}`,
        );
      }

      if (!seenFiles.has(entry.name)) {
        seenFiles.add(entry.name);
        files.push({
          bucket,
          path: entry.name,
        });
      }
    }

    if (!data.hasNext) {
      break;
    }

    if (!data.nextCursor || data.nextCursor === cursor) {
      throw new Error(
        `Storage pagination cursor is missing or repeated in ${bucket}/${storeId}`,
      );
    }

    cursor = data.nextCursor;
  }

  return files;
}

async function collectAllTraderFiles(
  adminClient: ReturnType<typeof createClient>,
  storeIds: string[],
  ensureLease: () => Promise<void>,
): Promise<StorageFile[]> {
  const allFiles: StorageFile[] = [];
  const seen = new Set<string>();

  for (const storeId of storeIds) {
    for (const bucket of BUCKETS) {
      await ensureLease();

      const files = await collectStoreFiles(
        adminClient,
        bucket,
        storeId,
        ensureLease,
      );

      for (const file of files) {
        const key = `${file.bucket}:${file.path}`;

        if (!seen.has(key)) {
          seen.add(key);
          allFiles.push(file);
        }
      }
    }
  }

  return allFiles;
}

async function deleteCollectedFiles(
  adminClient: ReturnType<typeof createClient>,
  files: StorageFile[],
  ensureLease: () => Promise<void>,
  progress: DeletionProgress,
): Promise<void> {
  for (
    let i = 0;
    i < files.length;
    i += DELETE_BATCH_SIZE
  ) {
    await ensureLease();

    const batch = files.slice(i, i + DELETE_BATCH_SIZE);
    const bucketGroups = new Map<string, string[]>();

    for (const file of batch) {
      const paths = bucketGroups.get(file.bucket) ?? [];

      if (!paths.includes(file.path)) {
        paths.push(file.path);
      }

      bucketGroups.set(file.bucket, paths);
    }

    for (const [bucket, paths] of bucketGroups) {
      await ensureLease();

      const { data, error } = await adminClient.storage
        .from(bucket)
        .remove(paths);

      if (error) {
        throw new Error(
          `Storage deletion failed in ${bucket}: ${error.message}`,
        );
      }

      if (!Array.isArray(data)) {
        throw new Error(
          `Storage deletion returned an invalid result in ${bucket}`,
        );
      }

      const expectedPaths = new Set(paths);
      const confirmedPaths = new Set<string>();

      for (const removedFile of data) {
        if (
          removedFile &&
          typeof removedFile.name === "string" &&
          expectedPaths.has(removedFile.name)
        ) {
          confirmedPaths.add(removedFile.name);
        }
      }

      // تحديث التقدم مباشرة بعد تأكيد Supabase للحذف.
      progress.filesDeleted += confirmedPaths.size;

      if (confirmedPaths.size !== expectedPaths.size) {
        const missingPaths = paths.filter(
          (path) => !confirmedPaths.has(path),
        );

        throw new Error(
          `Storage deletion confirmation incomplete in ${bucket}. ` +
          `Requested: ${paths.length}, confirmed: ${confirmedPaths.size}. ` +
          `Unconfirmed paths: ${missingPaths.slice(0, 10).join(", ")}`,
        );
      }
    }
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", {
      headers: corsHeaders,
    });
  }

  if (req.method !== "POST") {
    return respond(405, {
      error: "Method not allowed",
    });
  }

  let traderId = "";

  const progress: DeletionProgress = {
    phase: "initializing",
    filesDiscovered: 0,
    filesDeleted: 0,
    storesExpected: 0,
    storesDeleted: 0,
    authDeleted: false,
  };

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
    const serviceRoleKey = Deno.env.get(
      "SUPABASE_SERVICE_ROLE_KEY",
    );

    if (!supabaseUrl || !anonKey || !serviceRoleKey) {
      return respond(500, {
        error: "Server configuration is incomplete",
        ...progressDetails(progress),
      });
    }

    const authorization = req.headers.get("Authorization");

    if (!authorization) {
      return respond(401, {
        error: "Authorization required",
        ...progressDetails(progress),
      });
    }

    const userClient = createClient(
      supabaseUrl,
      anonKey,
      {
        global: {
          headers: {
            Authorization: authorization,
          },
        },
        auth: {
          autoRefreshToken: false,
          persistSession: false,
        },
      },
    );

    const {
      data: { user },
      error: userError,
    } = await userClient.auth.getUser();

    if (userError || !user) {
      return respond(401, {
        error: "Invalid session",
        ...progressDetails(progress),
      });
    }

    const adminClient = createClient(
      supabaseUrl,
      serviceRoleKey,
      {
        auth: {
          autoRefreshToken: false,
          persistSession: false,
        },
      },
    );

    const {
      data: adminProfile,
      error: adminError,
    } = await adminClient
      .from("profiles")
      .select("role, is_active")
      .eq("id", user.id)
      .maybeSingle();

    if (
      adminError ||
      !adminProfile ||
      adminProfile.role !== "admin" ||
      adminProfile.is_active !== true
    ) {
      return respond(403, {
        error: "Active administrator access required",
        ...progressDetails(progress),
      });
    }

    let body: Record<string, unknown>;

    try {
      const parsedBody = await req.json();

      if (
        !parsedBody ||
        typeof parsedBody !== "object" ||
        Array.isArray(parsedBody)
      ) {
        return respond(400, {
          error: "Invalid request body",
          ...progressDetails(progress),
        });
      }

      body = parsedBody as Record<string, unknown>;
    } catch {
      return respond(400, {
        error: "Invalid request body",
        ...progressDetails(progress),
      });
    }

    if (typeof body.trader_id !== "string") {
      return respond(400, {
        error: "Trader ID is required",
        ...progressDetails(progress),
      });
    }

    traderId = body.trader_id.trim();

    if (!UUID_REGEX.test(traderId)) {
      return respond(400, {
        error: "Invalid trader ID",
        ...progressDetails(progress),
      });
    }

    progress.phase = "verifying_trader";

    const {
      data: trader,
      error: traderError,
    } = await adminClient
      .from("profiles")
      .select("id, role, deletion_pending")
      .eq("id", traderId)
      .maybeSingle();

    if (traderError) {
      return respond(500, {
        error: "Could not verify trader account",
        trader_id: traderId,
        ...progressDetails(progress),
      });
    }

    if (!trader) {
      const {
        data: authData,
        error: authError,
      } = await adminClient.auth.admin.getUserById(traderId);

      if (authError) {
        if (isAuthUserNotFound(authError)) {
          return respond(200, {
            success: true,
            already_deleted: true,
            trader_id: traderId,
            message: "Trader was already deleted",
            ...progressDetails(progress),
          });
        }

        console.error(
          "Auth verification failed:",
          authError.message,
        );

        return respond(502, {
          error: "Could not verify Auth account. Retry safely.",
          trader_id: traderId,
          ...progressDetails(progress),
        });
      }

      if (authData?.user) {
        return respond(409, {
          error: "Trader profile is missing but Auth account still exists",
          trader_id: traderId,
          ...progressDetails(progress),
        });
      }

      return respond(502, {
        error: "Could not confirm Auth account deletion",
        trader_id: traderId,
        ...progressDetails(progress),
      });
    }

    if (trader.role !== "trader") {
      return respond(403, {
        error: "Target account is not a trader",
        trader_id: traderId,
        ...progressDetails(progress),
      });
    }

    const {
      data: authData,
      error: authError,
    } = await adminClient.auth.admin.getUserById(traderId);

    if (authError) {
      if (isAuthUserNotFound(authError)) {
        return respond(409, {
          error: "Trader profile exists but Auth account is missing",
          trader_id: traderId,
          ...progressDetails(progress),
        });
      }

      console.error(
        "Auth verification failed:",
        authError.message,
      );

      return respond(502, {
        error: "Could not verify trader Auth account. Retry.",
        trader_id: traderId,
        ...progressDetails(progress),
      });
    }

    if (!authData?.user) {
      return respond(409, {
        error: "Trader authentication account is missing",
        trader_id: traderId,
        ...progressDetails(progress),
      });
    }

    const leaseToken = crypto.randomUUID();

    progress.phase = "preparing_deletion";

    const {
      data: prepared,
      error: prepareError,
    } = await adminClient.rpc(
      "prepare_trader_deletion",
      {
        p_trader_id: traderId,
        p_admin_id: user.id,
        p_lease_token: leaseToken,
      },
    );

    if (prepareError || !prepared?.success) {
      const message = prepareError?.message || "";

      if (message.includes("associated orders")) {
        return respond(409, {
          error: "Deletion blocked: trader has associated orders",
          deletion_started: false,
          trader_id: traderId,
          ...progressDetails(progress),
        });
      }

      if (message.includes("already in progress")) {
        return respond(409, {
          error: "Another deletion operation is already in progress",
          retry_later: true,
          trader_id: traderId,
          ...progressDetails(progress),
        });
      }

      if (
        message.includes("Trader account not found") ||
        message.includes("Trader authentication account not found")
      ) {
        return respond(404, {
          error: "Trader account not found",
          trader_id: traderId,
          ...progressDetails(progress),
        });
      }

      if (message.includes("Unauthorized administrator")) {
        return respond(403, {
          error: "Administrator authorization failed",
          trader_id: traderId,
          ...progressDetails(progress),
        });
      }

      console.error(
        "Deletion preparation failed:",
        message,
      );

      return respond(500, {
        error: "Could not prepare trader deletion",
        trader_id: traderId,
        ...progressDetails(progress),
      });
    }

    let deletionCompleted = false;

    const ensureLease = async () => {
      await renewLease(
        adminClient,
        traderId,
        user.id,
        leaseToken,
      );
    };

    try {
      if (
        !Array.isArray(prepared.store_ids) ||
        !prepared.store_ids.every(
          (id: unknown) =>
            typeof id === "string" &&
            UUID_REGEX.test(id),
        )
      ) {
        throw new Error(
          "Invalid store IDs returned by deletion preparation",
        );
      }

      const storeIds = [
        ...new Set(prepared.store_ids as string[]),
      ];

      progress.storesExpected = storeIds.length;

      await ensureLease();

      progress.phase = "inventorying_storage";

      let allFiles: StorageFile[];

      try {
        allFiles = await collectAllTraderFiles(
          adminClient,
          storeIds,
          ensureLease,
        );

        progress.filesDiscovered = allFiles.length;
      } catch (error) {
        console.error(
          "Storage inventory failed:",
          error instanceof Error ? error.message : error,
        );

        progress.phase = "storage_inventory_failed";

        return respond(502, {
          success: false,
          deletion_pending: true,
          partial_deletion: false,
          trader_id: traderId,
          error: "Storage inventory incomplete. No files were deleted. Retry the request.",
          ...progressDetails(progress),
        });
      }

      progress.phase = "deleting_storage";

      try {
        await deleteCollectedFiles(
          adminClient,
          allFiles,
          ensureLease,
          progress,
        );
      } catch (error) {
        console.error(
          "Storage cleanup failed:",
          error instanceof Error ? error.message : error,
        );

        progress.phase = "storage_deletion_failed";

        return respond(502, {
          success: false,
          deletion_pending: true,
          partial_deletion: progress.filesDeleted > 0,
          trader_id: traderId,
          error: "Storage cleanup incomplete. Retry the same request.",
          ...progressDetails(progress),
        });
      }

      await ensureLease();

      progress.phase = "deleting_stores";

      if (storeIds.length > 0) {
        const {
          data,
          error: storeDeleteError,
        } = await adminClient
          .from("stores")
          .delete()
          .eq("owner_user_id", traderId)
          .in("id", storeIds)
          .select("id");

        if (storeDeleteError) {
          console.error(
            "Store deletion failed:",
            storeDeleteError.message,
          );

          return respond(502, {
            success: false,
            deletion_pending: true,
            partial_deletion: true,
            trader_id: traderId,
            error: "Could not delete trader stores. Retry the request.",
            ...progressDetails(progress),
          });
        }

        progress.storesDeleted = data?.length ?? 0;

        if (progress.storesDeleted !== progress.storesExpected) {
          progress.phase = "store_deletion_incomplete";

          return respond(502, {
            success: false,
            deletion_pending: true,
            partial_deletion: true,
            trader_id: traderId,
            error: "Not all planned stores were deleted. Retry after investigation.",
            ...progressDetails(progress),
          });
        }
      }

      await ensureLease();

      progress.phase = "deleting_auth";

      const {
        error: authDeleteError,
      } = await adminClient.auth.admin.deleteUser(traderId);

      if (authDeleteError) {
        console.error(
          "Auth deletion failed:",
          authDeleteError.message,
        );

        progress.phase = "auth_deletion_failed";

        return respond(502, {
          success: false,
          deletion_pending: true,
          partial_deletion: true,
          trader_id: traderId,
          error: "Stores and files were deleted, but Auth deletion failed. Retry the request.",
          ...progressDetails(progress),
        });
      }

      progress.authDeleted = true;
      progress.phase = "completed";
      deletionCompleted = true;

      return respond(200, {
        success: true,
        trader_id: traderId,
        buckets_processed: BUCKETS,
        orders_deleted: 0,
        message: "Trader and all associated stores deleted successfully",
        ...progressDetails(progress),
      });
    } finally {
      if (!deletionCompleted) {
        try {
          await releaseLease(
            adminClient,
            traderId,
            user.id,
            leaseToken,
          );
        } catch (releaseError) {
          console.error(
            "Lease release failed; it will expire automatically:",
            releaseError instanceof Error
              ? releaseError.message
              : releaseError,
          );
        }
      }
    }
  } catch (error) {
    console.error(
      "delete-trader error:",
      error,
    );

    progress.phase = "unexpected_error";

    return respond(500, {
      success: false,
      deletion_pending: Boolean(traderId),
      trader_id: traderId || undefined,
      error: "Unexpected server error. Check deletion status before retrying.",
      ...progressDetails(progress),
    });
  }
});
