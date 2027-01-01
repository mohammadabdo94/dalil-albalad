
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
  deletedCount: number;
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

// لا نعتبر أي خطأ 404 دليلاً على حذف حساب Auth.
function isAuthUserNotFound(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }

  const authError = error as {
    code?: string;
  };

  return authError.code === "user_not_found";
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

/**
 * جرد جميع ملفات متجر واحد في حاوية واحدة.
 * يستخدم listV2 ومؤشر nextCursor.
 * لا يتم حذف أي ملف هنا.
 */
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

    if (
      !data.nextCursor ||
      data.nextCursor === cursor
    ) {
      throw new Error(
        `Storage pagination cursor is missing or repeated in ${bucket}/${storeId}`,
      );
    }

    cursor = data.nextCursor;
  }

  return files;
}

/**
 * جرد جميع ملفات جميع المتاجر والحاويات قبل الحذف.
 */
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

/**
 * حذف الملفات بعد اكتمال الجرد.
 *
 * لا يزيد العداد إلا بناءً على أسماء الملفات
 * التي أعادتها Supabase بعد عملية الحذف.
 */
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

    const batch = files.slice(
      i,
      i + DELETE_BATCH_SIZE,
    );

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

      // نسجل الملفات التي أكدت Supabase حذفها فقط.
      progress.deletedCount += confirmedPaths.size;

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

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
    const serviceRoleKey = Deno.env.get(
      "SUPABASE_SERVICE_ROLE_KEY",
    );

    if (!supabaseUrl || !anonKey || !serviceRoleKey) {
      return respond(500, {
        error: "Server configuration is incomplete",
      });
    }

    // التحقق من جلسة المدير
    const authorization = req.headers.get("Authorization");

    if (!authorization) {
      return respond(401, {
        error: "Authorization required",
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
      });
    }

    // العميل الإداري داخل الخادم فقط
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

    // التحقق من المدير العام النشط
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
      });
    }

    // قراءة الطلب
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
        });
      }

      body = parsedBody as Record<string, unknown>;
    } catch {
      return respond(400, {
        error: "Invalid request body",
      });
    }

    if (typeof body.trader_id !== "string") {
      return respond(400, {
        error: "Trader ID is required",
      });
    }

    traderId = body.trader_id.trim();

    if (!UUID_REGEX.test(traderId)) {
      return respond(400, {
        error: "Invalid trader ID",
      });
    }

    // التحقق من حساب التاجر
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
      });
    }

    /*
     * إعادة المحاولة بعد حذف Auth سابقاً.
     * لا نعتبر الأخطاء المؤقتة دليلاً على حذف الحساب.
     */
    if (!trader) {
      const {
        data: authData,
        error: authError,
      } = await adminClient.auth.admin.getUserById(
        traderId,
      );

      if (authError) {
        if (isAuthUserNotFound(authError)) {
          return respond(200, {
            success: true,
            already_deleted: true,
            trader_id: traderId,
            message: "Trader was already deleted",
          });
        }

        console.error(
          "Auth verification failed:",
          authError.message,
        );

        return respond(502, {
          error: "Could not verify Auth account. Retry safely.",
        });
      }

      if (authData?.user) {
        return respond(409, {
          error: "Trader profile is missing but Auth account still exists",
        });
      }

      return respond(502, {
        error: "Could not confirm Auth account deletion",
      });
    }

    if (trader.role !== "trader") {
      return respond(403, {
        error: "Target account is not a trader",
      });
    }

    // التأكد من وجود حساب Auth
    const {
      data: authData,
      error: authError,
    } = await adminClient.auth.admin.getUserById(
      traderId,
    );

    if (authError) {
      if (isAuthUserNotFound(authError)) {
        return respond(409, {
          error: "Trader profile exists but Auth account is missing",
        });
      }

      console.error(
        "Auth verification failed:",
        authError.message,
      );

      return respond(502, {
        error: "Could not verify trader Auth account. Retry.",
      });
    }

    if (!authData?.user) {
      return respond(409, {
        error: "Trader authentication account is missing",
      });
    }

    // رمز حجز فريد للعملية الحالية
    const leaseToken = crypto.randomUUID();

    // المرحلة الأولى: تجهيز الحذف وحجز العملية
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
        });
      }

      if (message.includes("already in progress")) {
        return respond(409, {
          error: "Another deletion operation is already in progress",
          retry_later: true,
        });
      }

      if (
        message.includes("Trader account not found") ||
        message.includes("Trader authentication account not found")
      ) {
        return respond(404, {
          error: "Trader account not found",
        });
      }

      if (message.includes("Unauthorized administrator")) {
        return respond(403, {
          error: "Administrator authorization failed",
        });
      }

      console.error(
        "Deletion preparation failed:",
        message,
      );

      return respond(500, {
        error: "Could not prepare trader deletion",
      });
    }

    let deletionCompleted = false;
    let deletedFiles = 0;

    const ensureLease = async () => {
      await renewLease(
        adminClient,
        traderId,
        user.id,
        leaseToken,
      );
    };

    try {
      // استخدام المتاجر التي أعادتها دالة التحضير فقط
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

      await ensureLease();

      // المرحلة الثانية: جرد جميع الملفات
      // لا يبدأ الحذف قبل اكتمال الجرد بالكامل
      let allFiles: StorageFile[];

      try {
        allFiles = await collectAllTraderFiles(
          adminClient,
          storeIds,
          ensureLease,
        );
      } catch (error) {
        console.error(
          "Storage inventory failed:",
          error instanceof Error ? error.message : error,
        );

        return respond(502, {
          success: false,
          deletion_pending: true,
          partial_deletion: false,
          trader_id: traderId,
          files_deleted: 0,
          error: "Storage inventory incomplete. No files were deleted. Retry the request.",
        });
      }

      // المرحلة الثالثة: حذف الملفات
      const deletionProgress: DeletionProgress = {
        deletedCount: 0,
      };

      try {
        await deleteCollectedFiles(
          adminClient,
          allFiles,
          ensureLease,
          deletionProgress,
        );

        deletedFiles = deletionProgress.deletedCount;
      } catch (error) {
        deletedFiles = deletionProgress.deletedCount;

        console.error(
          "Storage cleanup failed:",
          error instanceof Error ? error.message : error,
        );

        return respond(502, {
          success: false,
          deletion_pending: true,
          partial_deletion: deletedFiles > 0,
          trader_id: traderId,
          files_deleted: deletedFiles,
          error: "Storage cleanup incomplete. Retry the same request.",
        });
      }

      await ensureLease();

      // المرحلة الرابعة: حذف المتاجر المسجلة في خطة التحضير
      let deletedStores: { id: string }[] = [];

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
            files_deleted: deletedFiles,
            error: "Could not delete trader stores. Retry the request.",
          });
        }

        deletedStores = data ?? [];

        // التأكد من حذف جميع المتاجر المسجلة في الخطة
        if (deletedStores.length !== storeIds.length) {
          return respond(502, {
            success: false,
            deletion_pending: true,
            partial_deletion: true,
            trader_id: traderId,
            stores_deleted: deletedStores.length,
            expected_stores: storeIds.length,
            files_deleted: deletedFiles,
            error: "Not all planned stores were deleted. Retry after investigation.",
          });
        }
      }

      await ensureLease();

      // المرحلة الخامسة: حذف حساب Auth
      const {
        error: authDeleteError,
      } = await adminClient.auth.admin.deleteUser(
        traderId,
      );

      if (authDeleteError) {
        console.error(
          "Auth deletion failed:",
          authDeleteError.message,
        );

        return respond(502, {
          success: false,
          deletion_pending: true,
          partial_deletion: true,
          stores_deleted: deletedStores.length,
          files_deleted: deletedFiles,
          trader_id: traderId,
          error: "Stores and files were deleted, but Auth deletion failed. Retry the request.",
        });
      }

      deletionCompleted = true;

      return respond(200, {
        success: true,
        trader_id: traderId,
        stores_deleted: deletedStores.length,
        files_deleted: deletedFiles,
        buckets_processed: BUCKETS,
        orders_deleted: 0,
        message: "Trader and all associated stores deleted successfully",
      });
    } finally {
      // تحرير الحجز عند الفشل.
      // إذا انقطع التنفيذ فجأة تنتهي صلاحية الحجز تلقائياً.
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

    return respond(500, {
      success: false,
      deletion_pending: Boolean(traderId),
      trader_id: traderId || undefined,
      error: "Unexpected server error. Check deletion status before retrying.",
    });
  }
});
