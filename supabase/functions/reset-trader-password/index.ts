
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function respond(status: number, data: object): Response {
  return new Response(JSON.stringify(data), {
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
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const publishableKey =
      Deno.env.get("SUPABASE_ANON_KEY") ||
      Deno.env.get("SUPABASE_PUBLISHABLE_KEY");

    if (!supabaseUrl || !serviceKey || !publishableKey) {
      return respond(500, {
        error: "Missing server configuration",
      });
    }

    const authHeader = req.headers.get("Authorization");

    if (!authHeader?.startsWith("Bearer ")) {
      return respond(401, { error: "Unauthorized" });
    }

    const userToken = authHeader.slice(7);

    const authClient = createClient(
      supabaseUrl,
      publishableKey,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      },
    );

    const { data: userData, error: userError } =
      await authClient.auth.getUser(userToken);

    if (userError || !userData.user) {
      return respond(401, { error: "Invalid session" });
    }

    const adminClient = createClient(
      supabaseUrl,
      serviceKey,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      },
    );

    const { data: adminProfile, error: adminError } =
      await adminClient
        .from("profiles")
        .select("role")
        .eq("id", userData.user.id)
        .maybeSingle();

    if (adminError || adminProfile?.role !== "admin") {
      return respond(403, {
        error: "Administrator access required",
      });
    }

    const body = await req.json();

    const username = String(body.username ?? "")
      .trim()
      .toLowerCase();

    const password = String(body.temporary_password ?? "");

    if (!/^[a-z0-9_]{3,32}$/.test(username)) {
      return respond(400, { error: "Invalid username" });
    }

    if (password.length < 8) {
      return respond(400, {
        error: "Password must be at least 8 characters",
      });
    }

    const { data: trader, error: traderError } =
      await adminClient
        .from("profiles")
        .select("id, username, role")
        .eq("username", username)
        .maybeSingle();

    if (traderError || !trader || trader.role !== "trader") {
      return respond(404, { error: "Trader not found" });
    }

    // توحيد البريد الإلكتروني وتحديث كلمة المرور
    const traderEmail = `${username}@dalil-albalad.local`;

    const { error: updateError } =
      await adminClient.auth.admin.updateUserById(
        trader.id,
        {
          email: traderEmail,
          email_confirm: true,
          password,
        },
      );

    if (updateError) {
      console.error("Password update failed:", updateError.message);

      return respond(500, {
        error: "Could not reset trader password",
      });
    }

    // إلزام التاجر بتغيير كلمة المرور عند أول دخول
    const { error: profileError } =
      await adminClient
        .from("profiles")
        .update({ must_change_password: true })
        .eq("id", trader.id)
        .eq("role", "trader");

    if (profileError) {
      console.error("Profile update failed:", profileError.message);

      return respond(500, {
        error: "Password changed, but profile status update failed",
      });
    }

    return respond(200, {
      success: true,
      username: trader.username,
      email: traderEmail,
      must_change_password: true,
    });

  } catch (error) {
    console.error("reset-trader-password error:", error);

    return respond(500, {
      error: "Unexpected server error",
    });
  }
});
