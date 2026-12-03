# Install or upgrade Cairn

Read this file only when `cairn` is not found, when `cairn skill` reports an
unknown command, or when the user asks to install Cairn. For day-to-day browser
work, run `cairn skill` and follow its output.

On Linux, Cairn provides the `cairn` command (compatible alias `ego-browser`)
and does not need the ego lite desktop app. Follow
[install-linux.md](install-linux.md). On macOS and Windows, the upstream ego lite
app provides the `ego-browser` command; once it is installed and onboarding is
complete, no additional setup is normally needed.

Upstream ego lite website: https://lite.ego.app/

## Upgrade an older ego lite

If the command exists but `skill` reports `Unknown command: skill`, the installed build is older than this skill. Ask the user for approval, then run:

```bash
ego-browser upgrade
```

If `upgrade` is also an unknown command, reinstall with the steps for the user's operating system. Then continue with "After installing: confirm `ego-browser` is available" in that file.

## Install

The install steps, the commands that confirm the installation, and the troubleshooting differ by operating system. Read the file for the machine you are running on and follow it to the end:

- macOS: [install-macos.md](install-macos.md)
- Windows: [install-windows.md](install-windows.md)
- Linux: [install-linux.md](install-linux.md) (Cairn, the recommended route here)
- Other platforms: there is no installer. Have the user check https://lite.ego.app/ for a build; if none exists, the browser host is not available on this machine.

## Onboarding

For the macOS and Windows app, onboarding is a step the user completes in the GUI:

- Choose to import data from Chrome or another browser as needed.
- Onboarding registers the `ego-browser` command on the PATH (Cairn keeps it
  as an alias).

After the app opens, wait for the user to confirm they've finished onboarding before continuing. The per-platform file explains how to confirm the command is available afterwards.

## After that, return to the original task

Once the environment is ready, return to the user's original task: run `cairn skill`
(fallback: `ego-browser skill`) and follow its output.
