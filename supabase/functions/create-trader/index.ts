import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info, x-supabase-api-version",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function getDefaultKey(envName: string, legacyName?: string): string {
  const raw = Deno.env.get(envName);

  if (raw) {
    const keys = JSON.parse(raw);
    if (keys.default) return keys.default;
  }

  if (legacyName) {
    const legacy = Deno.env.get(legacyName);
    if (legacy) return legacy;
  }

  throw new Error(`Missing server configuration: ${envName}`);
}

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
    const url = Deno.env.get("SUPABASE_URL");
    if (!url) {
      return respond(500, { error: "Server configuration error" });
    }

    const publishableKey = getDefaultKey(
      "SUPABASE_PUBLISHABLE_KEYS",
      "SUPABASE_ANON_KEY",
    );

    const secretKey = getDefaultKey(
      "SUPABASE_SECRET_KEYS",
      "SUPABASE_SERVICE_ROLE_KEY",
    );

    const authorization = req.headers.get("Authorization");
    const match = authorization?.match(/^Bearer\s+(.+)$/i);

    if (!match) {
      return respond(401, { error: "Authentication required" });
    }

    const userToken = match[1];

    // Verify the identity of the signed-in user.
    const authClient = createClient(url, publishableKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });

    const { data: userData, error: authError } =
      await authClient.auth.getUser(userToken);

    if (authError || !userData.user) {
      return respond(401, { error: "Invalid session" });
    }

    // Server-only client for protected admin operations.
    const adminClient = createClient(url, secretKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });

    // Only the general administrator may create trader accounts.
    const { data: adminProfile, error: adminError } =
      await adminClient
        .from("profiles")
        .select("role")
        .eq("id", userData.user.id)
        .maybeSingle();

 if (adminError) {
  console.error("Admin profile query failed:", adminError.message);

  return respond(500, {
    error: "Could not verify administrator profile",
  });
}

if (!adminProfile) {
  console.error(
    "Admin profile not found for user:",
    userData.user.id,
  );

  return respond(403, {
    error: "Administrator profile not found",
  });
}

if (adminProfile.role !== "admin") {
  console.error(
    "User role is not admin:",
    adminProfile.role,
  );

  return respond(403, {
    error: "Admin access required",
  });
}
  

    let body: Record<string, unknown>;

    try {
      const parsed = await req.json();

      if (
        !parsed ||
        typeof parsed !== "object" ||
        Array.isArray(parsed)
      ) {
        return respond(400, { error: "Invalid request body" });
      }

      body = parsed as Record<string, unknown>;
    } catch {
      return respond(400, { error: "Invalid JSON" });
    }

    const username = String(body.username ?? "")
      .trim()
      .toLowerCase();

    const fullName = String(body.full_name ?? "").trim();
    const storeName = String(body.store_name ?? "").trim();
    const password = String(body.temporary_password ?? "");
    const sectionId = String(body.section_id ?? "").trim();

    const description = String(body.description ?? "").trim();
    const phone = String(body.phone ?? "").trim();
    const address = String(body.address ?? "").trim();

    if (!/^[a-z0-9_]{3,32}$/.test(username)) {
      return respond(400, {
        error: "Username must be 3-32 characters: letters, numbers or underscore",
      });
    }

    if (
      !fullName ||
      !storeName ||
      !sectionId ||
      password.length < 8
    ) {
      return respond(400, {
        error: "Complete required fields. Password must be at least 8 characters.",
      });
    }

    // The selected section must exist and be active.
    const { data: section, error: sectionError } =
      await adminClient
        .from("sections")
        .select("id")
        .eq("id", sectionId)
        .eq("is_active", true)
        .maybeSingle();

    if (sectionError || !section) {
      return respond(400, {
        error: "Invalid or inactive section",
      });
    }

    // Check whether the username is already used.
    const { data: existing, error: usernameError } =
      await adminClient
        .from("profiles")
        .select("id")
        .ilike("username", username)
        .maybeSingle();

    if (usernameError) {
      return respond(500, { error: "Could not check username" });
    }

    if (existing) {
      return respond(409, { error: "Username already exists" });
    }

    // Internal email used by the username-based login flow.
    const email = `${username}@login.dalil-albalad.invalid`;

    const { data: created, error: createError } =
      await adminClient.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: {
          full_name: fullName,
        },
      });

    if (createError || !created.user) {
      return respond(400, {
        error: "Could not create authentication account",
      });
    }

    const userId = created.user.id;

    // Create the trader profile.
    const { error: profileInsertError } =
      await adminClient
        .from("profiles")
        .insert({
          id: userId,
          username,
          full_name: fullName,
          role: "trader",
          must_change_password: true,
        });

    if (profileInsertError) {
      await adminClient.auth.admin.deleteUser(userId);

      return respond(500, {
        error: "Could not create trader profile",
      });
    }

    // Create the trader's store.
    const { error: storeInsertError } =
      await adminClient
        .from("stores")
        .insert({
          owner_user_id: userId,
          section_id: sectionId,
          name: storeName,
          description,
          phone,
          address,
          is_active: true,
        });

    if (storeInsertError) {
      await adminClient
        .from("profiles")
        .delete()
        .eq("id", userId);

      await adminClient.auth.admin.deleteUser(userId);

      return respond(500, {
        error: "Could not create trader store",
      });
    }

    return respond(201, {
      success: true,
      message: "Trader account created successfully",
      trader: {
        id: userId,
        username,
        full_name: fullName,
        store_name: storeName,
        must_change_password: true,
      },
    });
  } catch (error) {
    console.error("create-trader error:", error);

    return respond(500, {
      error: "Unexpected server error",
    });
  }
});
