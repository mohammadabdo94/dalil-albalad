

import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const TARGET_TRADER_ID =
  "542e028d-6502-4432-8f20-7d6e2efca128";

const TARGET_STORE_ID =
  "cfd5944a-2222-4d13-97da-ab98c73e5aae";

const TARGET_USERNAME = "hhddhdhdhh";

function respond(status: number, body: object) {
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
    const serviceKey =
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

    if (!supabaseUrl || !anonKey || !serviceKey) {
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
      return respond(401, { error: "Invalid session" });
    }

    const adminClient = createClient(
      supabaseUrl,
      serviceKey,
      {
        auth: {
          autoRefreshToken: false,
          persistSession: false,
        },
      },
    );

    // التحقق من أن المنفذ مدير عام.
    const { data: adminProfile, error: adminError } =
      await adminClient
        .from("profiles")
        .select("role")
        .eq("id", user.id)
        .maybeSingle();

    if (adminError || adminProfile?.role !== "admin") {
      return respond(403, {
        error: "Administrator access required",
      });
    }

    // هذه النسخة مخصصة لحساب الاختبار المحدد فقط.
    const { data: trader, error: traderError } =
      await adminClient
        .from("profiles")
        .select("id, username, role")
        .eq("id", TARGET_TRADER_ID)
        .maybeSingle();

    if (
      traderError ||
      !trader ||
      trader.role !== "trader" ||
      trader.username !== TARGET_USERNAME
    ) {
      return respond(404, {
        error: "Target trader verification failed",
      });
    }

    // التأكد من ملكية المتجر.
    const { data: stores, error: storesError } =
      await adminClient
        .from("stores")
        .select("id")
        .eq("id", TARGET_STORE_ID)
        .eq("owner_user_id", TARGET_TRADER_ID);

    if (
      storesError ||
      !stores ||
      stores.length !== 1
    ) {
      return respond(409, {
        error: "Target store verification failed",
      });
    }

    // لا نحذف أي حساب لديه طلبات.
    const { count: ordersCount, error: ordersError } =
      await adminClient
        .from("orders")
        .select("id", {
          count: "exact",
          head: true,
        })
        .eq("store_id", TARGET_STORE_ID);

    if (ordersError || ordersCount !== 0) {
      return respond(409, {
        error: "Deletion blocked: store has orders or order check failed",
        orders_count: ordersCount,
      });
    }

    // فحص المنتجات والعروض قبل الحذف.
    const { count: productsCount, error: productsError } =
      await adminClient
        .from("products")
        .select("id", {
          count: "exact",
          head: true,
        })
        .eq("store_id", TARGET_STORE_ID);

    const { count: offersCount, error: offersError } =
      await adminClient
        .from("daily_offers")
        .select("id", {
          count: "exact",
          head: true,
        })
        .eq("store_id", TARGET_STORE_ID);

    if (
      productsError ||
      offersError ||
      productsCount !== 0 ||
      offersCount !== 0
    ) {
      return respond(409, {
        error: "Deletion blocked: products or offers exist, or checks failed",
        products_count: productsCount,
        offers_count: offersCount,
      });
    }

    // فحص ملفات المتجر في مخازن الصور المعروفة.
    const buckets = ["product-images", "store-covers"];

    for (const bucket of buckets) {
      const { data: files, error: storageError } =
        await adminClient.storage
          .from(bucket)
          .list(TARGET_STORE_ID, {
            limit: 100,
            offset: 0,
          });

      if (storageError) {
        return respond(500, {
          error: "Could not verify store storage files",
          bucket,
        });
      }

      if (files && files.length > 0) {
        return respond(409, {
          error: "Deletion blocked: storage files require review",
          bucket,
          files_count: files.length,
        });
      }
    }

    // حذف المتجر أولاً بسبب علاقة الملكية مع حساب Auth.
    const { data: deletedStores, error: storeDeleteError } =
      await adminClient
        .from("stores")
        .delete()
        .eq("id", TARGET_STORE_ID)
        .eq("owner_user_id", TARGET_TRADER_ID)
        .select("id");

    if (
      storeDeleteError ||
      !deletedStores ||
      deletedStores.length !== 1
    ) {
      console.error(
        "Store deletion failed:",
        storeDeleteError?.message,
      );

      return respond(500, {
        error: "Could not delete the target store",
      });
    }

    // حذف حساب Auth، ويحذف profiles تلقائياً بعلاقة CASCADE.
    const { error: authDeleteError } =
      await adminClient.auth.admin.deleteUser(
        TARGET_TRADER_ID,
      );

    if (authDeleteError) {
      console.error(
        "Auth deletion failed after store deletion:",
        authDeleteError.message,
      );

      return respond(500, {
        error: "Store deleted, but trader account deletion failed. Manual recovery is required.",
        partial_deletion: true,
      });
    }

    return respond(200, {
      success: true,
      message: "Test trader and store deleted successfully",
      trader_id: TARGET_TRADER_ID,
      store_id: TARGET_STORE_ID,
    });

  } catch (error) {
    console.error("Delete trader error:", error);

    return respond(500, {
      error: "Unexpected server error",
    });
  }
});
