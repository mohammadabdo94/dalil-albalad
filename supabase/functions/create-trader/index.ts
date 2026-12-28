
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function getKey(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed.default ?? Object.values(parsed)[0] as string;
  } catch {
    return raw;
  }
}

function reply(status: number, data: object) {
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
    return reply(405, { error: "Method not allowed" });
  }

  const authHeader = req.headers.get("Authorization");
  const token = authHeader?.replace(/^Bearer\s+/i, "");

  if (!authHeader || !token || token === authHeader) {
    return reply(401, { error: "Authentication required" });
  }

  const url = Deno.env.get("SUPABASE_URL");
  const publishableKey = getKey(
    Deno.env.get("SUPABASE_PUBLISHABLE_KEYS"),
  ) ?? Deno.env.get("SUPABASE_ANON_KEY");

  const secretKey = getKey(
    Deno.env.get("SUPABASE_SECRET_KEYS"),
  ) ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

  if (!url || !publishableKey || !secretKey) {
    return reply(500, { error: "Server configuration error" });
  }

  const authClient = createClient(url, publishableKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });

  const { data: userData, error: authError } =
    await authClient.auth.getUser(token);

  if (authError || !userData.user) {
    return reply(401, { error: "Invalid session" });
  }

  const adminClient = createClient(url, secretKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });

  const { data: adminProfile, error: profileError } =
    await adminClient
      .from("profiles")
      .select("role")
      .eq("id", userData.user.id)
      .maybeSingle();

  if (
    profileError ||
    !adminProfile ||
    adminProfile.role !== "admin"
  ) {
    return reply(403, { error: "Admin access required" });
  }

  let body: Record<string, unknown>;

  try {
    body = await req.json();
  } catch {
    return reply(400, { error: "Invalid JSON" });
  }

  const username = String(body.username ?? "").trim().toLowerCase();
  const fullName = String(body.full_name ?? "").trim();
  const storeName = String(body.store_name ?? "").trim();
  const password = String(body.temporary_password ?? "");
  const sectionId = String(body.section_id ?? "");

  const description = String(body.description ?? "").trim();
  const phone = String(body.phone ?? "").trim();
  const address = String(body.address ?? "").trim();

  if (!/^[a-z0-9_]{3,32}$/.test(username)) {
    return reply(400, { error: "Invalid username" });
  }

  if (!fullName || !storeName || !sectionId || password.length < 8) {
    return reply(400, {
      error: "Complete all required fields. Password must be at least 8 characters.",
    });
  }

  const { data: section, error: sectionError } =
    await adminClient
      .from("sections")
      .select("id")
      .eq("id", sectionId)
      .eq("is_active", true)
      .maybeSingle();

  if (sectionError || !section) {
    return reply(400, { error: "Invalid or inactive section" });
  }

  const { data: existing } = await adminClient
    .from("profiles")
    .select("id")
    .ilike("username", username)
    .maybeSingle();

  if (existing) {
    return reply(409, { error: "Username already exists" });
  }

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
    return reply(400, {
      error: "Could not create account. Check username and try again.",
    });
  }

  const userId = created.user.id;

  const { error: insertProfileError } = await adminClient
    .from("profiles")
    .insert({
      id: userId,
      username,
      full_name: fullName,
      role: "trader",
      must_change_password: true,
    });

  if (insertProfileError) {
    await adminClient.auth.admin.deleteUser(userId);
    return reply(500, { error: "Could not create trader profile" });
  }

  const { error: insertStoreError } = await adminClient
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

  if (insertStoreError) {
    await adminClient.from("profiles").delete().eq("id", userId);
    await adminClient.auth.admin.deleteUser(userId);
    return reply(500, { error: "Could not create trader store" });
  }

  return reply(201, {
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
});
