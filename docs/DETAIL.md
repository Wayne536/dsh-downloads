# Downloads

Downloads is a DeepSeek Harness bundle with three parts: a Host-side download registry, a floating progress panel in the Web GUI, and three tools an agent can call.

## What you see

A small download button sits at the bottom-right of the window. Clicking it opens the Downloads card, where a link can be pasted and started without a conversation; those files land in the system **Downloads** folder, and an existing name never gets overwritten.

When a transfer is running, the card shows it. Every session shares the card, because the registry lives in the Host process, not in one conversation. Each row shows the file name, a progress bar, the percentage, the current speed, and the remaining time; a running row also has a cancel control. The header collapses the card into a small pill with the active count and overall progress. Finished, failed, and cancelled rows stay for a few minutes so the outcome is visible, and **Clear finished** removes them.

The card is also the place to look after a turn ends: transfers keep running, and it keeps updating.

## Tools

- `download_file` — download an http(s) URL. `path` accepts a file path or an existing directory; a relative path resolves against the session working directory. Without `path`, the file lands in the session working directory. The call returns the download id and target path immediately, or waits when `wait: true` is passed.
- `watch_download` — follow a file another process is already writing, or a whole directory whose files are accumulating (a bulk fetcher saving one file per symbol). A directory becomes one aggregate row with the file count, total size, and write speed. Pass `total_bytes` when the final size is known so the bar can show a percentage; otherwise the row shows bytes with an indeterminate bar. The row settles after the size stops changing for about eight seconds.
- `download_control` — `list`, `cancel` a running id, or `clear` settled rows.

The panel's input accepts both: an `http(s)` URL downloads, and a local path (`H:\...`, `\\...`, `/...`, `~/...`) starts a watch on that file or folder.

## Always-on folders

`POST /plugins/dsh-downloads/resident` with `{"path": "…", "enabled": true}` makes a folder always-on: the panel polls it every two seconds and opens a row by itself the moment its contents grow, so a download started by another tool shows up without anyone pasting a path first. `enabled: false` removes it, and `GET` on the same route lists what is registered.

Only growth opens a row — a larger total or more files. Deleting files does not look like a transfer. The list persists in `<DSH_HOME>/storages/dsh-downloads/resident.json`, so it survives a plugin reload and an app restart. A directory scan walks subdirectories (up to 20 000 files), so a data root holding one folder per dataset still reports the real total.

Partial data is written to `<target>.part` and renamed into place on success, so a finished name never holds a half-written file. A cancelled transfer removes its `.part` file; a failed one keeps it for inspection.

## Limits

- HTTP and HTTPS only; no resume after an interruption, no authentication prompts, and no per-directory choice beyond the `path` argument.
- The transfer writes where it is told, which can be outside the workspace that the session's file policy restricts; prefer the session working directory.
- Watching only reports the size the file already has. It cannot know a total the writer never declares, and it treats eight unchanged seconds as the end. A watched directory sums every file inside it, so unrelated writes in the same folder also count. Stopping a watch row only stops watching; nothing on disk is touched.
- The panel needs the Web GUI's HTTP server, which every Web and Desktop profile has. A headless composition still gets the tools but no panel.
