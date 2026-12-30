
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

  let adminClient: ReturnType<typeof createClient> | null = null;
  let newUserId: string | null = null;
  let profileCreated = false;

  // تنظيف أي حساب تم إنشاؤه جزئياً.
  async function cleanupCreatedAccount() {
    if (!adminClient || !newUserId) return;

    if (profileCreated) {
      const { error } = await adminClient
        .from("profiles")
        .delete()
        .eq("id", newUserId);

      if (error) {
        console.error("Profile cleanup failed:", error.message);
      }
    }

    const { error: authDeleteError } =
      await adminClient.auth.admin.deleteUser(newUserId);

    if (authDeleteError) {
      console.error(
        "Auth cleanup failed:",
        authDeleteError.message,
      );
    }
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

    adminClient = createClient(
      supabaseUrl,
      serviceRoleKey,
      {
        auth: {
          autoRefreshToken: false,
          persistSession: false,
        },
      },
    );

    // التحقق من صلاحية المدير العام.
    const {
      data: adminProfile,
      error: adminProfileError,
    } = await adminClient
      .from("profiles")
      .select("role")
      .eq("id", user.id)
      .maybeSingle();

    if (
      adminProfileError ||
      !adminProfile ||
      adminProfile.role !== "admin"
    ) {
      return respond(403, {
        error: "Only administrators can create traders",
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

    const username = String(
      body.username ?? "",
    ).trim().toLowerCase();

    const temporaryPassword = String(
      body.temporary_password ?? "",
    );

    const fullName = String(
      body.full_name ?? "",
    ).trim();

    const storeName = String(
      body.store_name ?? "",
    ).trim();

    const parentSectionId = String(
      body.parent_section_id ?? "",
    ).trim();

    const sectionId = String(
      body.section_id ?? "",
    ).trim();

    const description = String(
      body.description ?? "",
    ).trim();

    const phone = String(
      body.phone ?? "",
    ).trim();

    const address = String(
      body.address ?? "",
    ).trim();

    if (
      !username ||
      !temporaryPassword ||
      !fullName ||
      !storeName ||
      !parentSectionId ||
      !sectionId
    ) {
      return respond(400, {
        error: "Please fill in all required fields",
      });
    }

    if (!/^[a-z0-9_]{3,30}$/.test(username)) {
      return respond(400, {
        error: "Username must be 3-30 characters and contain only letters, numbers, or underscores",
      });
    }

    if (temporaryPassword.length < 8) {
      return respond(400, {
        error: "Temporary password must be at least 8 characters",
      });
    }

    if (
      fullName.length > 150 ||
      storeName.length > 150 ||
      description.length > 2000 ||
      phone.length > 40 ||
      address.length > 300
    ) {
      return respond(400, {
        error: "One or more fields exceed the allowed length",
      });
    }

    // التحقق من القسم الرئيسي.
    const {
      data: parentSection,
      error: parentError,
    } = await adminClient
      .from("sections")
      .select("id")
      .eq("id", parentSectionId)
      .is("parent_id", null)
      .eq("is_active", true)
      .maybeSingle();

    if (parentError || !parentSection) {
      return respond(400, {
        error: "Invalid or inactive main section",
      });
    }

    // معرفة ما إذا كان للقسم الرئيسي فروع نشطة.
    const {
      data: childSections,
      error: childrenError,
    } = await adminClient
      .from("sections")
      .select("id")
      .eq("parent_id", parentSectionId)
      .eq("is_active", true);

    if (childrenError) {
      return respond(500, {
        error: "Could not verify subsections",
      });
    }

    if (childSections && childSections.length > 0) {
      const {
        data: section,
        error: sectionError,
      } = await adminClient
        .from("sections")
        .select("id")
        .eq("id", sectionId)
        .eq("parent_id", parentSectionId)
        .eq("is_active", true)
        .maybeSingle();

      if (sectionError || !section) {
        return respond(400, {
          error: "Please select a valid active subsection",
        });
      }
    } else {
      if (sectionId !== parentSectionId) {
        return respond(400, {
          error: "Invalid section selection",
        });
      }
    }

    // فحص اسم المستخدم قبل إنشاء الحساب.
    const {
      data: existingProfiles,
      error: usernameError,
    } = await adminClient
      .from("profiles")
      .select("id")
      .ilike("username", username)
      .limit(1);

    if (usernameError) {
      return respond(500, {
        error: "Could not verify username",
      });
    }

    if (existingProfiles && existingProfiles.length > 0) {
      return respond(409, {
        error: "Username already exists",
      });
    }

    // إنشاء حساب Auth بالبريد المعتمد.
    const traderEmail =
      `${username}@dalil-albalad.local`;

    const {
      data: createdUser,
      error: createUserError,
    } = await adminClient.auth.admin.createUser({
      email: traderEmail,
      password: temporaryPassword,
      email_confirm: true,
      user_metadata: {
        username,
        full_name: fullName,
      },
    });

    if (createUserError || !createdUser.user) {
      console.error(
        "Trader Auth creation failed:",
        createUserError?.message,
      );

      return respond(400, {
        error: createUserError?.message ??
          "Could not create trader account",
      });
    }

    newUserId = createdUser.user.id;

    // إنشاء الملف الشخصي.
    const {
      error: profileInsertError,
    } = await adminClient
      .from("profiles")
      .insert({
        id: newUserId,
        username,
        full_name: fullName,
        role: "trader",
        must_change_password: true,
      });

    if (profileInsertError) {
      console.error(
        "Trader profile creation failed:",
        profileInsertError.message,
      );

      await cleanupCreatedAccount();

      return respond(500, {
        error: "Could not create trader profile",
        details: profileInsertError.message,
      });
    }

    profileCreated = true;

    // إنشاء متجر التاجر.
    const {
      data: createdStore,
      error: storeInsertError,
    } = await adminClient
      .from("stores")
      .insert({
        owner_user_id: newUserId,
        section_id: sectionId,
        name: storeName,
        description,
        phone,
        address,
        is_active: true,
      })
      .select("id")
      .single();

    if (storeInsertError || !createdStore) {
      console.error(
        "Trader store creation failed:",
        storeInsertError?.message,
      );

      await cleanupCreatedAccount();

      return respond(500, {
        error: "Could not create trader store",
        details: storeInsertError?.message ??
          "Store creation failed",
      });
    }

    return respond(200, {
      success: true,
      message: "Trader account and store created successfully",
      user_id: newUserId,
      store_id: createdStore.id,
      username,
      email: traderEmail,
    });

  } catch (error) {
    console.error("Create trader error:", error);

    if (newUserId) {
      await cleanupCreatedAccount();
    }

    return respond(500, {
      error: error instanceof Error
        ? error.message
        : "Unexpected server error",
    });
  }
});
