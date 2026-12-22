# 独立项目交付 · Standalone projects

Use your own repository, editor, design system, build tools and tests. Submit a dedicated delivery directory from anywhere. AppGacha does not mount your workspace, run frontend build scripts or call another model. Run these commands through your AppGacha CLI launcher.

## Delivery format

- Include index.html and manifest.json at the root. A minimal manifest is {"name":"Night Shift","permissions":[]}. Optional window, backend and hostApiVersion "1" follow the runtime contract. The host assigns eggId, version, wish and createdBy. Leave them out.
- Use relative asset paths, local external scripts and local CSS. Compiled framework output works if it follows the runtime contract. Avoid inline scripts, remote assets, frontend Node, localStorage and bare package imports. A standard window has a 38 px title bar. Use egg.storage for persistence and declare the storage permission.
- Include only delivery files. Supported frontend files are html, css, js, mjs, json, svg, png, jpg, jpeg, webp, gif, ico, mp3, ogg, wav, woff, woff2 and ttf. Use icon.svg for the shelf. Shared base.css, icons.svg, widget.css, widget.js, icons-manifest.json and vendor/ are supplied by the host. Do not submit them.
- For Node, set backend to {"entry":"backend.cjs"}. Supply a bundled backend.cjs or a backend-src project with JS/TS and exact npm dependencies. Exclude generated appgacha.lock.json and node_modules. See guide topic backend. Checks may fetch packages. User approval is separate and the real backend is disabled during verification.
- No keys, hidden files, user data, links or build reports. Limits apply to 128 files, 500 KiB per file (2 MiB for backend.cjs) and 5 MiB per encoded request including JSON and base64. Always inspect the file list with --dry-run before submitting unfamiliar output.

## CLI

    appgacha submit ./dist --dry-run
    appgacha submit ./dist --scenarios - --output preview.png < scenarios.json
    appgacha install --draft-id ID --expected-revision N

Dry run checks local packaging only. Standard submit writes a new draft and waits for isolated verification. Use --install on the submit command for immediate shelf installation after successful verification. Without scenarios a new submission tests startup only. Keep scenarios.json and screenshots outside dist. On failure, read the JSON receipt and fix your local source. To replace a pending submission in full, use its returned ID and current revision.

    appgacha submit ./dist --draft-id ID --expected-revision N --output retry.png

This removes omitted files, preserves submitted regression scenarios and invalidates old approvals. Installed apps cannot be replaced through submit. No extra request to create a draft is needed.

## MCP

Call submit_project with files containing {path, content} for UTF-8 text, or {path, content, encoding:"base64"} for binary assets. Use relative forward-slash paths. Pass wish optionally. Only resubmissions take draft_id and expected_revision. Then call check_draft, poll get_job and verify result.ok. Use get_preview for screenshots. Call request_install only for authorized delivery and confirm result.installed via get_job. Pin expected_revision for all three operations.
