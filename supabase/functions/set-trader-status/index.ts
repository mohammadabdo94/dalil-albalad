
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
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

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return respond(405, { error: "Method not allowed" });
  }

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

    const authorization = req.headers.get("Authorization");

    if (!authorization) {
      return respond(401, {
        error: "Authorization required",
      });
    }

    // التحقق من جلسة المستخدم الذي طلب العملية
    const userClient = createClient(
      supabaseUrl,
      anonKey,
      {
        global: {
          headers: { Authorization: authorization },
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

    // عميل إداري يعمل داخل الخادم فقط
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

    // التحقق من أن المنفذ مدير عام نشط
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
        error: "Only active administrators can manage traders",
      });
    }

    // قراءة البيانات
    let body: Record<string, unknown>;

    try {
      body = await req.json();
    } catch {
      return respond(400, {
        error: "Invalid request body",
      });
    }

    const traderId = String(body.trader_id ?? "").trim();
    const isActive = body.is_active;

    if (!UUID_REGEX.test(traderId)) {
      return respond(400, {
        error: "Invalid trader ID",
      });
    }

    if (typeof isActive !== "boolean") {
      return respond(400, {
        error: "is_active must be a boolean",
      });
    }

    // التأكد من وجود التاجر وأنه تاجر وليس مديراً
    const { data: traderProfile, error: traderError } =
      await adminClient
        .from("profiles")
        .select("id, role, is_active")
        .eq("id", traderId)
        .maybeSingle();

    if (traderError) {
      return respond(500, {
        error: "Could not verify trader account",
      });
    }

    if (!traderProfile || traderProfile.role !== "trader") {
      return respond(404, {
        error: "Trader account not found",
      });
    }

    // التأكد من وجود حساب Auth
    const {
      data: authUserData,
      error: authUserError,
    } = await adminClient.auth.admin.getUserById(traderId);

    if (authUserError || !authUserData?.user) {
      return respond(404, {
        error: "Trader authentication account not found",
      });
    }

    // تحديث قاعدة البيانات ذرياً:
    // حالة الحساب والمتاجر تتغير معاً أو لا يتغير أي منهما.
    const { data: result, error: rpcError } =
      await adminClient.rpc("set_trader_status_atomic", {
        p_trader_id: traderId,
        p_is_active: isActive,
        p_admin_id: user.id,
      });

    if (rpcError || !result?.success) {
      return respond(500, {
        error: "Could not update trader database status",
      });
    }

    // مزامنة حالة الحظر في Auth بعد نجاح قاعدة البيانات.
    // إذا فشلت هذه الخطوة تبقى حماية قاعدة البيانات فعالة،
    // ويمكن إعادة إرسال الطلب للمزامنة دون تكرار تغيير المتاجر.
    const { error: banError } =
      await adminClient.auth.admin.updateUserById(
        traderId,
        {
          ban_duration: isActive ? "none" : "876000h",
        },
      );

    if (banError) {
      console.error(
        "Trader Auth status synchronization failed:",
        banError.message,
      );

      return respond(502, {
        success: false,
        database_updated: true,
        auth_sync_pending: true,
        is_active: isActive,
        message:
          "Database updated, but authentication status synchronization failed. Retry the same request.",
      });
    }

    return respond(200, {
      success: true,
      database_updated: true,
      auth_synced: true,
      trader_id: traderId,
      is_active: isActive,
      stores_updated: result.stores_updated ?? 0,
      unchanged: result.unchanged ?? false,
      message: isActive
        ? "Trader activated successfully"
        : "Trader deactivated successfully",
    });
  } catch (error) {
    console.error("set-trader-status error:", error);

    return respond(500, {
      error: "Internal server error",
    });
  }
});
