
// EcoTrack - Admin User Management
// Deploy: supabase functions deploy manage-users
//
// Required Supabase Edge Function secrets:
// SUPABASE_URL
// SUPABASE_ANON_KEY
// SUPABASE_SERVICE_ROLE_KEY
//
// Optional:
// INVITE_REDIRECT_URL

import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
    },
  });
}

function isValidUuid(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
      .test(value);
}

function cleanText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.trim();
  return cleaned ? cleaned : null;
}

const allowedRoles = ["resident", "official", "collector"];

Deno.serve(async (req) => {
  console.log("manage-users: request received", req.method);

  if (req.method === "OPTIONS") {
    console.log("manage-users: handling OPTIONS preflight");

    return new Response("ok", {
      status: 200,
      headers: corsHeaders,
    });
  }
  
  if (req.method !== "POST") {
    return json({ error: "Method not allowed." }, 405);
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

    if (!supabaseUrl || !anonKey || !serviceRoleKey) {
      console.error("Missing required Supabase environment variables.");
      return json({ error: "Server configuration is incomplete." }, 500);
    }

    // 1. Authenticate the requesting user.
    const authHeader = req.headers.get("Authorization");

    if (!authHeader) {
      return json({ error: "Authorization token is required." }, 401);
    }

    const userClient = createClient(supabaseUrl, anonKey, {
      global: {
        headers: { Authorization: authHeader },
      },
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });

    const {
      data: { user },
      error: authError,
    } = await userClient.auth.getUser();

    if (authError || !user) {
      return json({ error: "Not authenticated." }, 401);
    }

    // 2. Create the trusted server-side client.
    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });

    // 3. Verify that the caller is an active administrator.
    const { data: caller, error: callerError } = await admin
      .from("profiles")
      .select("id, full_name, is_admin, is_active")
      .eq("id", user.id)
      .maybeSingle();

    if (callerError) {
      console.error("Could not verify administrator:", callerError);
      return json({ error: "Unable to verify administrator account." }, 500);
    }

    if (!caller || caller.is_admin !== true || caller.is_active !== true) {
      return json({
        error: "Forbidden. Only active administrators can manage accounts.",
      }, 403);
    }

    // 4. Read the requested operation.
    let body: Record<string, unknown>;

    try {
      body = await req.json();
    } catch {
      return json({ error: "Invalid JSON request body." }, 400);
    }

    const action = body.action;

    // Helper: write an audit record.
    async function writeAudit(
      actionName: string,
      targetId: string | null,
      targetName: string | null,
      details: Record<string, unknown> = {},
    ) {
      const { error } = await admin.from("audit_logs").insert({
        actor_id: caller.id,
        actor_name: caller.full_name,
        action: actionName,
        target_user_id: targetId,
        target_name: targetName,
        details,
      });

      if (error) {
        console.error("Audit log insert failed:", error);
        throw new Error(
          "The operation succeeded, but its audit log could not be saved.",
        );
      }
    }

    // --------------------------------------------------
    // ACTION: LIST ACCOUNTS
    // --------------------------------------------------
    if (action === "list") {
      // Retrieve all Auth users to obtain their email addresses.
      const authUsers = [];
      const perPage = 1000;
      let page = 1;

      while (true) {
        const { data, error } = await admin.auth.admin.listUsers({
          page,
          perPage,
        });

        if (error) {
          console.error("Auth user listing failed:", error);
          return json({ error: "Unable to retrieve account emails." }, 500);
        }

        authUsers.push(...data.users);

        if (data.users.length < perPage) break;
        page++;
      }

      // Retrieve profile information and purok names.
      const { data: profiles, error: profilesError } = await admin
        .from("profiles")
        .select("*, collection_zones(zone_name)")
        .order("created_at", { ascending: false });

      if (profilesError) {
        console.error("Profile listing failed:", profilesError);
        return json({ error: "Unable to retrieve account profiles." }, 500);
      }

      // Match Auth email addresses with their corresponding profiles.
      const emailById = new Map(
        authUsers.map((authUser) => [
          authUser.id,
          authUser.email ?? null,
        ]),
      );

      const accounts = (profiles || []).map((profile) => ({
        ...profile,
        email: emailById.get(profile.id) ?? null,
      }));

      return json({
        success: true,
        users: accounts,
      });
    }

    // --------------------------------------------------
    // ACTION: INVITE
    // --------------------------------------------------
    if (action === "invite") {
      const email = cleanText(body.email)?.toLowerCase();
      const fullName = cleanText(body.full_name);
      const role = body.role;
      const phoneNumber = cleanText(body.phone_number);

      const zoneId = body.zone_id === "" ||
          body.zone_id === null ||
          body.zone_id === undefined
        ? null
        : body.zone_id;

      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return json({ error: "Please provide a valid email address." }, 400);
      }

      if (!fullName) {
        return json({ error: "Full name is required." }, 400);
      }

      if (role !== "official" && role !== "collector") {
        return json({
          error:
            "Invitations are only allowed for Official or Collector accounts.",
        }, 400);
      }

      if (zoneId !== null && !isValidUuid(zoneId)) {
        return json({ error: "Invalid zone ID." }, 400);
      }

      // The Auth trigger creates a default resident profile.
      // We assign the requested staff role after the invitation succeeds.
      const inviteOptions: {
        data: Record<string, unknown>;
        redirectTo?: string;
      } = {
        data: {
          full_name: fullName,
          phone_number: phoneNumber,
          zone_id: zoneId,
        },
      };

      const redirectUrl = Deno.env.get("INVITE_REDIRECT_URL");

      if (redirectUrl) {
        inviteOptions.redirectTo = redirectUrl;
      }

      const { data: inviteData, error: inviteError } =
        await admin.auth.admin.inviteUserByEmail(email, inviteOptions);

      if (inviteError || !inviteData.user) {
        console.error("Invitation failed:", inviteError);

        return json({
          error: inviteError?.message ?? "Unable to send invitation.",
        }, 400);
      }

      const invitedUser = inviteData.user;

      // The on_auth_user_created trigger should already have created
      // this profile with role = resident.
      const { data: updatedProfile, error: profileError } = await admin
        .from("profiles")
        .update({
          full_name: fullName,
          phone_number: phoneNumber,
          zone_id: zoneId,
          role,
          is_admin: false,
          is_active: true,
        })
        .eq("id", invitedUser.id)
        .select("id, full_name, role, is_active")
        .maybeSingle();

      if (profileError || !updatedProfile) {
        console.error("Invited profile setup failed:", profileError);

        // Attempt cleanup so an incompletely configured account
        // is not left behind.
        const { error: cleanupError } = await admin.auth.admin.deleteUser(
          invitedUser.id,
        );

        if (cleanupError) {
          console.error("Invitation cleanup failed:", cleanupError);
        }

        return json({
          error:
            "Invitation was created, but account setup failed. Please check Supabase Auth before retrying.",
        }, 500);
      }

      try {
        await writeAudit(
          "user_invited",
          invitedUser.id,
          fullName,
          { email, role },
        );
      } catch (error) {
        return json({
          error: error instanceof Error
            ? error.message
            : "Audit logging failed.",
          account_created: true,
        }, 500);
      }

      return json({
        success: true,
        message: `${role} invitation sent successfully.`,
        user: updatedProfile,
      });
    }

    // --------------------------------------------------
    // The remaining actions require an existing target.
    // --------------------------------------------------
    if (
      action !== "update" &&
      action !== "set_active" &&
      action !== "delete"
    ) {
      return json({ error: "Unknown account-management action." }, 400);
    }

    const targetId = body.user_id;

    if (!isValidUuid(targetId)) {
      return json({ error: "A valid user ID is required." }, 400);
    }

    if (targetId === caller.id) {
      return json({
        error:
          "You cannot modify or delete your own administrator account here.",
      }, 403);
    }

    const { data: target, error: targetError } = await admin
      .from("profiles")
      .select(
        "id, full_name, role, is_admin, is_active, phone_number, zone_id",
      )
      .eq("id", targetId)
      .maybeSingle();

    if (targetError) {
      console.error("Target lookup failed:", targetError);
      return json({ error: "Unable to find the target account." }, 500);
    }

    if (!target) {
      return json({ error: "User account not found." }, 404);
    }

    // Never let this function modify or delete another administrator.
    if (target.is_admin === true) {
      return json({
        error: "Administrator accounts are protected from these operations.",
      }, 403);
    }

    // --------------------------------------------------
    // ACTION: UPDATE PROFILE / ROLE
    // --------------------------------------------------
    if (action === "update") {
      const changes: Record<string, unknown> = {};

      if (Object.hasOwn(body, "full_name")) {
        const fullName = cleanText(body.full_name);

        if (!fullName) {
          return json({ error: "Full name cannot be empty." }, 400);
        }

        changes.full_name = fullName;
      }

      if (Object.hasOwn(body, "phone_number")) {
        changes.phone_number = cleanText(body.phone_number);
      }

      if (Object.hasOwn(body, "zone_id")) {
        const zoneId = body.zone_id === "" || body.zone_id === null
          ? null
          : body.zone_id;

        if (zoneId !== null && !isValidUuid(zoneId)) {
          return json({ error: "Invalid zone ID." }, 400);
        }

        changes.zone_id = zoneId;
      }

      if (Object.hasOwn(body, "role")) {
        if (
          typeof body.role !== "string" ||
          !allowedRoles.includes(body.role)
        ) {
          return json({ error: "Invalid account role." }, 400);
        }

        changes.role = body.role;
        changes.is_admin = false;
      }

      if (Object.keys(changes).length === 0) {
        return json({ error: "No profile changes were provided." }, 400);
      }

      const { data: updated, error: updateError } = await admin
        .from("profiles")
        .update(changes)
        .eq("id", targetId)
        .select("id, full_name, role, is_active, phone_number, zone_id")
        .single();

      if (updateError) {
        console.error("Profile update failed:", updateError);
        return json({ error: "Unable to update account details." }, 400);
      }

      try {
        await writeAudit(
          "user_updated",
          targetId,
          updated.full_name,
          { changes },
        );
      } catch (error) {
        return json({
          error: error instanceof Error
            ? error.message
            : "Audit logging failed.",
          account_updated: true,
        }, 500);
      }

      return json({
        success: true,
        message: "Account updated successfully.",
        user: updated,
      });
    }

    // --------------------------------------------------
    // ACTION: ACTIVATE / DEACTIVATE
    // --------------------------------------------------
    if (action === "set_active") {
      if (typeof body.is_active !== "boolean") {
        return json({ error: "is_active must be true or false." }, 400);
      }

      const { data: updated, error: updateError } = await admin
        .from("profiles")
        .update({ is_active: body.is_active })
        .eq("id", targetId)
        .select("id, full_name, role, is_active")
        .single();

      if (updateError) {
        console.error("Account status update failed:", updateError);
        return json({ error: "Unable to change account status." }, 400);
      }

      try {
        await writeAudit(
          body.is_active ? "user_activated" : "user_deactivated",
          targetId,
          updated.full_name,
          { is_active: body.is_active },
        );
      } catch (error) {
        return json({
          error: error instanceof Error
            ? error.message
            : "Audit logging failed.",
          account_updated: true,
        }, 500);
      }

      return json({
        success: true,
        message: body.is_active
          ? "Account activated successfully."
          : "Account deactivated successfully.",
        user: updated,
      });
    }

   
    // --------------------------------------------------
    // ACTION: PERMANENT DELETE
    // --------------------------------------------------
    if (action === "delete") {
      if (
        target.role !== "resident" &&
        target.role !== "official" &&
        target.role !== "collector"
      ) {
        return json({
          error: "This account type cannot be deleted.",
        }, 403);
      }

      // Residents with report history must be preserved.
      if (target.role === "resident") {
        const [
          { count: reportCount, error: reportError },
          { count: updateCount, error: updateError },
        ] = await Promise.all([
          admin
            .from("missed_pickup_reports")
            .select("*", { count: "exact", head: true })
            .eq("resident_id", targetId),

          admin
            .from("report_updates")
            .select("*", { count: "exact", head: true })
            .eq("updated_by", targetId),
        ]);

        if (reportError || updateError) {
          console.error("Resident history check failed:", {
            reportError,
            updateError,
          });

          return json({
            error: "Unable to verify resident history. Please try again.",
          }, 500);
        }

        if ((reportCount ?? 0) > 0 || (updateCount ?? 0) > 0) {
          return json({
            error:
              "This resident has existing reports or report history. Deactivate the account instead to preserve those records.",
            protected_records: {
              missed_pickup_reports: reportCount ?? 0,
              report_updates: updateCount ?? 0,
            },
          }, 409);
        }
      }

      // Delete the Auth user. The linked profile is removed by
      // the existing profiles.id -> auth.users.id CASCADE relationship.
      // SMS recipient references are automatically set to NULL.
      const { error: deleteError } = await admin.auth.admin.deleteUser(
        targetId,
      );

      if (deleteError) {
        console.error("Account deletion failed:", deleteError);

        return json({
          error:
            "This account could not be deleted because it may still have related records. Deactivate it instead to preserve its history.",
        }, 409);
      }

      try {
        await writeAudit(
          "user_deleted",
          targetId,
          target.full_name,
          { previous_role: target.role },
        );
      } catch (error) {
        return json({
          error: error instanceof Error
            ? error.message
            : "Audit logging failed.",
          account_deleted: true,
        }, 500);
      }

      return json({
        success: true,
        message: "Account permanently deleted.",
      });
    }
    
    return json({ error: "Unsupported action." }, 400);
  } catch (error) {
    console.error("manage-users error:", error);

    return json({
      error: error instanceof Error
        ? error.message
        : "An unexpected server error occurred.",
    }, 500);
  }
});
