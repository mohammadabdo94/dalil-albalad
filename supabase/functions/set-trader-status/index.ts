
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

    // التحقق من جلسة المستخدم الذي أرسل الطلب.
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

    // عميل إداري يعمل داخل الخادم فقط.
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

    // التحقق من أن المنفذ مدير عام نشط.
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
        error: "Only active administrators can manage traders",
      });
    }

    let body;

    try {
      body = await req.json();
    } catch {
      return respond(400, {
        error: "Invalid request body",
      });
    }

    const traderId = String(body.trader_id ?? "").trim();
    const isActive = body.is_active;

    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
        .test(traderId)
    ) {
      return respond(400, {
        error: "Invalid trader ID",
      });
    }

    if (typeof isActive !== "boolean") {
      return respond(400, {
        error: "is_active must be true or false",
      });
    }

    // جلب حساب التاجر والتأكد من نوعه.
    const {
      data: trader,
      error: traderError,
    } = await adminClient
      .from("profiles")
      .select("id, role, is_active, full_name")
      .eq("id", traderId)
      .maybeSingle();

    if (traderError) {
      return respond(500, {
        error: "Could not verify trader account",
      });
    }

    if (!trader || trader.role !== "trader") {
      return respond(404, {
        error: "Trader account not found",
      });
    }

    // جلب جميع متاجر التاجر.
    const {
      data: stores,
      error: storesError,
    } = await adminClient
      .from("stores")
      .select("id, is_active, paused_by_trader_deactivation")
      .eq("owner_user_id", traderId);

    if (storesError || !stores) {
      return respond(500, {
        error: "Could not retrieve trader stores",
      });
    }

    // التغييرات التي سنحتاج إلى التراجع عنها عند الفشل.
    let changedStoreIds: string[] = [];
    let profileChanged = false;
    let authChanged = false;

    // استعادة حالة الحساب والمتاجر عند فشل العملية.
    async function rollback() {
      if (changedStoreIds.length > 0) {
        const { error } = await adminClient
          .from("stores")
          .update({
            is_active: !isActive,
            paused_by_trader_deactivation: isActive,
          })
          .in("id", changedStoreIds);

        if (error) {
          console.error("Store rollback failed:", error.message);
        }
      }

      if (profileChanged) {
        const { error } = await adminClient
          .from("profiles")
          .update({ is_active: !isActive })
          .eq("id", traderId);

        if (error) {
          console.error("Profile rollback failed:", error.message);
        }
      }

      if (authChanged) {
        const { error } =
          await adminClient.auth.admin.updateUserById(
            traderId,
            {
              ban_duration: isActive ? "876000h" : "none",
            },
          );

        if (error) {
          console.error("Auth rollback failed:", error.message);
        }
      }
    }

    // أولاً: تغيير حالة Auth.
    const {
      error: authUpdateError,
    } = await adminClient.auth.admin.updateUserById(
      traderId,
      {
        ban_duration: isActive ? "none" : "876000h",
      },
    );

    if (authUpdateError) {
      return respond(500, {
        error: "Could not update authentication status",
      });
    }

    authChanged = true;

    if (isActive) {
      // إعادة تشغيل المتاجر التي أوقفناها بسبب تعطيل التاجر فقط.
      const pausedIds = stores
        .filter(
          (store) =>
            store.paused_by_trader_deactivation === true,
        )
        .map((store) => store.id);

      if (pausedIds.length > 0) {
        const { data, error } = await adminClient
          .from("stores")
          .update({
            is_active: true,
            paused_by_trader_deactivation: false,
          })
          .in("id", pausedIds)
          .eq("paused_by_trader_deactivation", true)
          .select("id");

        if (error) {
          await rollback();

          return respond(500, {
            error: "Could not reactivate trader stores",
          });
        }

        changedStoreIds = (data ?? []).map(
          (store) => store.id,
        );
      }

    } else {
      // إيقاف المتاجر النشطة فقط.
      // المتاجر المتوقفة يدوياً لا تتغير.
      const activeIds = stores
        .filter((store) => store.is_active === true)
        .map((store) => store.id);

      if (activeIds.length > 0) {
        const { data, error } = await adminClient
          .from("stores")
          .update({
            is_active: false,
            paused_by_trader_deactivation: true,
          })
          .in("id", activeIds)
          .eq("is_active", true)
          .select("id");

        if (error) {
          await rollback();

          return respond(500, {
            error: "Could not deactivate trader stores",
          });
        }

        changedStoreIds = (data ?? []).map(
          (store) => store.id,
        );
      }
    }

    // تحديث حالة حساب التاجر.
    const {
      error: profileUpdateError,
    } = await adminClient
      .from("profiles")
      .update({ is_active: isActive })
      .eq("id", traderId)
      .eq("role", "trader");

    if (profileUpdateError) {
      await rollback();

      return respond(500, {
        error: "Could not update trader profile",
      });
    }

    profileChanged = true;

    return respond(200, {
      success: true,
      trader_id: traderId,
      is_active: isActive,
      stores_updated: changedStoreIds.length,
      message: isActive
        ? "Trader account reactivated successfully"
        : "Trader account deactivated successfully",
    });

  } catch (error) {
    console.error("Set trader status error:", error);

    return respond(500, {
      error: "Unexpected server error",
    });
  }
});
