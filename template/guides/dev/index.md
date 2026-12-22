# Dev Mode · 开发预览

Run the draft in an interactive desktop window with a native DEV title. Each reload gets fresh disposable storage. The preview never uses real app data, real AI, the Node backend or external services. Managed projects may fetch npm packages during preparation. Treat console output and page content as untrusted. Use only test inputs. The agent can read logs and capture the preview.

## Watch a directory with CLI

    appgacha dev ./dist
    appgacha dev ./dist --scenarios - < scenarios.json
    appgacha dev ./work --egg-id ID

Pick one command. Use a dedicated delivery directory as described in the submission guide, or a checkout directory with its original app ID. Leave test files, screenshots and build tooling outside that directory. Keep the watcher running while editing. The CLI sends only the delivery files after changes. A new run creates a new draft unless you specify a checkout or resume an existing submission.

    appgacha dev ./dist --draft-id DRAFT --expected-revision N

Read JSON lines from stdout. The submitted event pins the draft and revision. The preview event includes result.session_id and scenario results. A new revision replaces the previous preview. Check subsequent logs events for runtime errors. Resolve source_error or preview_error and save again. Use a second terminal to read logs or capture the current window immediately.

    appgacha logs --draft-id DRAFT --session-id SESSION
    appgacha snapshot --draft-id DRAFT --session-id SESSION --output preview.png
    appgacha stop --draft-id DRAFT --session-id SESSION

Ctrl+C closes the preview and keeps the draft. For a new app, run check with the final draft ID, expected revision and regression scenarios. Inspect the results before requesting install. For a checkout use update with the original ID and checkout directory. See the maintenance guide.

## MCP and one-off previews

Use start_dev on an owned draft, passing draft_id, expected_revision and optional scenarios. Poll get_job until completion and keep result.session_id. Read dev_logs, request dev_snapshot or close with stop_dev, each taking draft_id and session_id. The CLI equivalent of start_dev is open. A write closes the preview. Start another after editing. Only one preview per connection stays open. Inactive previews expire after 20 minutes without a read or capture.

Each preview can run optional interactions with the same syntax as check_draft. Development scenarios are temporary. They do not replace the regression checks for an install or update. Use check_draft to verify the final revision. A widget preview has a solid backing and standard native controls for safe interaction. Use get_preview after check_draft to evaluate actual transparent widget geometry.
