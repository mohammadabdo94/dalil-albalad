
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

function respond(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
    },
  });
}

async function deleteStoreFiles(
  adminClient: ReturnType<typeof createClient>,
  bucket: string,
  storeId: string,
) {
  const folders = [storeId];
  const files: string[] = [];

  // جرد المجلدات والملفات بصورة تكرارية
  while (folders.length > 0) {
    const currentPath = folders.pop()!;

    let offset = 0;

    while (true) {
      const { data: entries, error } = await adminClient.storage
        .from(bucket)
        .list(currentPath, {
          limit: PAGE_SIZE,
          offset,
          sortBy: { column: "name", order: "asc" },
        });

      if (error) {
        throw new Error(
          `Storage listing failed in ${bucket}: ${error.message}`,
        );
      }

      if (!entries || entries.length === 0) {
        break;
      }

      for (const entry of entries) {
        const path = `${currentPath}/${entry.name}`;

        if (entry.id === null) {
          folders.push(path);
        } else {
          files.push(path);
        }
      }

      if (entries.length < PAGE_SIZE) {
        break;
      }

      offset += PAGE_SIZE;
    }
  }

  // حذف الملفات على دفعات
  for (let i = 0; i < files.length; i += DELETE_BATCH_SIZE) {
    const batch = files.slice(i, i + DELETE_BATCH_SIZE);

    const { error } = await adminClient.storage
      .from(bucket)
      .remove(batch);

    if (error) {
      throw new Error(
        `Storage deletion failed in ${bucket}: ${error.message}`,
      );
    }
  }

  return files.length;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return respond(405, { error: "Method not allowed" });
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

    const userClient = createClient(supabaseUrl, anonKey, {
      global: {
        headers: { Authorization: authorization },
      },
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    });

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
    const { data: adminProfile, error: adminError } =
      await adminClient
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
      body = await req.json();
    } catch {
      return respond(400, {
        error: "Invalid request body",
      });
    }

    traderId = String(body.trader_id ?? "").trim();

    if (!UUID_REGEX.test(traderId)) {
      return respond(400, {
        error: "Invalid trader ID",
      });
    }

    // التحقق من الحساب المستهدف
    const { data: trader, error: traderError } =
      await adminClient
        .from("profiles")
        .select("id, role, deletion_pending")
        .eq("id", traderId)
        .maybeSingle();

    if (traderError) {
      return respond(500, {
        error: "Could not verify trader account",
      });
    }

    // دعم إعادة المحاولة إذا اكتمل حذف Auth سابقاً
    // ولم يصل رد النجاح إلى المستدعي
    if (!trader) {
      const { data: authData, error: authError } =
        await adminClient.auth.admin.getUserById(traderId);

      if (
        authError &&
        !authData?.user
      ) {
        return respond(200, {
          success: true,
          already_deleted: true,
          trader_id: traderId,
          message: "Trader was already deleted",
        });
      }

      return respond(409, {
        error: "Trader profile is missing but Auth account still exists",
      });
    }

    if (trader.role !== "trader") {
      return respond(403, {
        error: "Target account is not a trader",
      });
    }

    // التأكد من وجود حساب Auth
    const { data: authData, error: authError } =
      await adminClient.auth.admin.getUserById(traderId);

    if (authError || !authData?.user) {
      return respond(409, {
        error: "Trader authentication account is missing",
      });
    }

    // المرحلة الأولى: قفل الحساب والمتاجر وفحص الطلبات
    const { data: prepared, error: prepareError } =
      await adminClient.rpc("prepare_trader_deletion", {
        p_trader_id: traderId,
        p_admin_id: user.id,
      });

    if (prepareError || !prepared?.success) {
      const message = prepareError?.message || "";

      if (message.includes("associated orders")) {
        return respond(409, {
          error: "Deletion blocked: trader has associated orders",
          deletion_started: false,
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

      console.error("Deletion preparation failed:", message);

      return respond(500, {
        error: "Could not prepare trader deletion",
      });
    }

    // جلب جميع المتاجر التابعة للتاجر
    const { data: stores, error: storesError } =
      await adminClient
        .from("stores")
        .select("id")
        .eq("owner_user_id", traderId);

    if (storesError || !stores) {
      return respond(502, {
        success: false,
        deletion_pending: true,
        partial_deletion: false,
        error: "Could not retrieve trader stores. Retry the request.",
      });
    }

    const storeIds = stores.map((store) => store.id);

    let deletedFiles = 0;

    // المرحلة الثانية: تنظيف ملفات جميع المتاجر
    for (const storeId of storeIds) {
      for (const bucket of BUCKETS) {
        try {
          deletedFiles += await deleteStoreFiles(
            adminClient,
            bucket,
            storeId,
          );
        } catch (error) {
          console.error(
            "Storage cleanup failed:",
            error instanceof Error ? error.message : error,
          );

          return respond(502, {
            success: false,
            deletion_pending: true,
            partial_deletion: true,
            trader_id: traderId,
            error: "Storage cleanup incomplete. Retry the same request.",
          });
        }
      }
    }

    // المرحلة الثالثة: حذف المتاجر
    // الطلبات لا تحذف، وقاعدة البيانات تمنع حذف متجر له طلبات
    const { data: deletedStores, error: storeDeleteError } =
      await adminClient
        .from("stores")
        .delete()
        .eq("owner_user_id", traderId)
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
      });
    }

    // المرحلة الرابعة: حذف حساب Auth
    // ملف profiles يحذف تلقائياً بعلاقة CASCADE
    const { error: authDeleteError } =
      await adminClient.auth.admin.deleteUser(traderId);

    if (authDeleteError) {
      console.error(
        "Auth deletion failed:",
        authDeleteError.message,
      );

      return respond(502, {
        success: false,
        deletion_pending: true,
        partial_deletion: true,
        stores_deleted: deletedStores?.length ?? 0,
        files_deleted: deletedFiles,
        trader_id: traderId,
        error: "Stores and files were deleted, but Auth deletion failed. Retry the request.",
      });
    }

    return respond(200, {
      success: true,
      trader_id: traderId,
      stores_deleted: deletedStores?.length ?? 0,
      files_deleted: deletedFiles,
      buckets_processed: BUCKETS,
      orders_deleted: 0,
      message: "Trader and all associated stores deleted successfully",
    });
  } catch (error) {
    console.error("delete-trader error:", error);

    return respond(500, {
      success: false,
      deletion_pending: Boolean(traderId),
      trader_id: traderId || undefined,
      error: "Unexpected server error",
    });
  }
});
