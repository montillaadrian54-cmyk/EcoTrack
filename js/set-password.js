
import { sb, $ , esc } from "./common.js";

const form = $("#password-form");
const message = $("#msg");
const help = $("#help");
const saveButton = $("#save-btn");

const ROUTE = {
  resident: "resident.html",
  collector: "collector.html",
  official: "official.html",
};

function showMessage(text, type = "err") {
  message.innerHTML = text
    ? `<div class="flash ${type}">${esc(text)}</div>`
    : "";
}

async function initialize() {
  // Supabase handles the invitation callback URL and establishes
  // the authenticated session when the link is valid.
  const { data, error } = await sb.auth.getSession();

  if (error) {
    console.error("Invitation session error:", error);
    help.textContent = "We could not verify your invitation.";
    showMessage("Unable to verify your invitation. Please try the email link again.");
    return;
  }

  if (!data.session) {
    help.textContent = "Your invitation link may have expired or already been used.";
    showMessage(
      "No active invitation session was found. Please ask the administrator to send you a new invitation.",
    );
    return;
  }

  form.hidden = false;
  help.textContent = "Choose a secure password for your EcoTrack account.";
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  showMessage("");

  const formData = new FormData(form);
  const password = String(formData.get("password") || "");
  const confirmPassword = String(
    formData.get("confirm_password") || "",
  );

  if (password.length < 8) {
    showMessage("Your password must contain at least 8 characters.");
    return;
  }

  if (password !== confirmPassword) {
    showMessage("The passwords do not match.");
    return;
  }

  saveButton.disabled = true;
  saveButton.textContent = "Saving password...";

  try {
    const {
      data: { user },
      error: passwordError,
    } = await sb.auth.updateUser({ password });

    if (passwordError) {
      showMessage(passwordError.message);
      return;
    }

    if (!user) {
      showMessage("Password updated, but your account session could not be verified.");
      return;
    }

    const { data: profile, error: profileError } = await sb
      .from("profiles")
      .select("role, is_active")
      .eq("id", user.id)
      .maybeSingle();

    if (profileError || !profile) {
      console.error("Profile lookup failed:", profileError);
      showMessage(
        "Your password was saved, but your EcoTrack profile could not be loaded. Please contact the administrator.",
      );
      return;
    }

    if (!profile.is_active) {
      await sb.auth.signOut();
      showMessage("This account has been deactivated. Please contact the administrator.");
      return;
    }

    const destination = ROUTE[profile.role];

    if (!destination) {
      showMessage("Your account role is not recognized. Please contact the administrator.");
      return;
    }

    help.textContent = "Password saved successfully. Opening your dashboard...";
    showMessage("Your password has been set successfully!", "ok");

    location.replace(destination);
  } catch (error) {
    console.error("Password setup failed:", error);
    showMessage(
      error instanceof Error
        ? error.message
        : "An unexpected error occurred. Please try again.",
    );
  } finally {
    saveButton.disabled = false;
    saveButton.textContent = "Save password";
  }
});

initialize();
