# 维护已安装应用 · Maintain an installed app

Use this workflow when the user wants to improve an existing capsule. A normal submit or request_install creates a separate app. Only the user can grant maintenance access to a particular connection and app in Settings → External agents → Authorized connections → App maintenance. The original creator also needs this grant.

## CLI

    appgacha apps
    appgacha inspect --egg-id ID
    appgacha checkout ID ./work

Use the egg_id from apps. Checkout creates a new directory containing the installed delivery files and a private revision receipt. It excludes data/, wish history, diagnostics, shared host assets and managed build outputs. It cannot recover an original framework repository from compiled assets. Keep .appgacha-checkout.json unchanged. Edit locally using any tools. Keep scripts, tests and screenshots outside the delivery directory. See guide topic submission for supported files.

    appgacha update ID ./work --check-only --scenarios - --output preview.png < scenarios.json
    appgacha update ID ./work --wish "Add tempo presets"

The first command replaces the isolated draft, runs clean checks and leaves the installed app open. Inspect check.result.ok, diagnostics and the preview. The second submits the full directory again, reruns the checks and publishes if successful. Omitted files are removed. Confirm updated=true. Only run this command when the user intends to apply the change. The same working directory can be used for subsequent updates. Supply scenarios again for each new version.

## MCP

1. Use list_apps and inspect_app. Only authorized apps appear. Call checkout_app with egg_id and optionally expected_base from base_revision. The default returns a draft receipt. Use format "files" to return portable source as well.
2. Use read_file and edit_file, or replace all files with submit_project using the draft_id, expected_revision and optionally both egg_id and expected_base. Update the draft revision after every write.
3. Run check_draft and wait with get_job until result.ok=true. Review get_preview and any scenarios. Only startup is checked by default. Use request_update with the same egg_id, draft_id and exact expected_revision. Poll get_job for result.updated=true. Use a new checkout after publication.
4. On a stale draft or changed source, preserve local work, inspect the current version and reapply changes to a fresh checkout. If another editor published an update, the user may need to renew access. Do not force an overwrite or create another app as a fallback.

## Scope

Updates close app views, verify a disposable copy of existing data when present, back up the previous version and replace code while preserving the app ID and current data. The host keeps migration details private. Startup checks use simulated external services and do not execute the real Node backend. Backend approval is separate. Only the user can restore a backup in AppGacha. Restore also replaces user data with the backed-up data.
