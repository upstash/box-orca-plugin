# Upstash Box for Orca

Run each [Orca](https://www.onorca.dev) workspace in its own [Upstash Box](https://upstash.com/docs/box).
Orca connects to the box over SSH and runs your coding agent there.

Tested with Orca 1.4.301 on macOS.

## Requirements

- Orca 1.4.256 or later
- Node.js 20 or later, `git` and `ssh`
- An Upstash Box API key from the [Upstash Console](https://console.upstash.com)
- A git repository with a remote

## Set up

```bash
npx -y github:upstash/box-orca-plugin#v0.2.0 setup
```

Setup asks for your API key (or reads `UPSTASH_BOX_API_KEY`), then:

- stores it in `~/.upstash/box-orca/config.json` (mode 600)
- creates an SSH key at `~/.upstash/box-orca/id_ed25519` and registers it on your account
- adds the Upstash Box SSH gateway host key to `~/.ssh/known_hosts`
- installs the adapter at `~/.upstash/box-orca/bin/box-orca`, so Orca can run it without your shell `PATH`

Check it with `~/.upstash/box-orca/bin/box-orca doctor`.

Options:

- `--github`: let workspaces push to GitHub with your local `gh` login. See
  [Pushing to GitHub](#pushing-to-github). `--github none` turns it off.
- `--size small|medium|large`

## Install the plugin

In Orca, open Settings > Plugins > Install from git URL and paste:

```
https://github.com/upstash/box-orca-plugin.git#v0.2.0
```

Then create a workspace and pick **Upstash Box** under Run on > Per-Workspace Environment. If it
isn't listed, turn on **Settings > Experimental > Cloud VM** in Orca.

## What happens

On create:

1. A new box is created.
2. The box fetches your repository's default branch from GitHub (`upstream`'s if you have one, else
   `origin`'s), and only the commits it can't get there are uploaded from your machine as a git
   bundle. If the box can't fetch (a private repository without `--github`), the whole history is
   uploaded instead.
3. The box checks out the exact commit Orca selected on the workspace branch at
   `/workspace/home/repo`, with your git name and email. It gets the same remotes as your local
   repository (so Orca recognizes forks), over HTTPS, with their push settings and without
   credentials from your local URLs. Remotes that aren't HTTP(S) or SSH, such as local paths, are
   left out.
4. The box downloads Orca's server for your Orca version from Orca's GitHub release, so Orca
   doesn't have to copy it over SSH file by file.
5. Orca connects over SSH.

Claude Code is set up to skip its first-run screens. It still asks once whether you trust the
checkout, because trusting it applies the branch's own `.claude` settings.

If create stops partway (it fails, times out, or Orca quits), deleting the workspace in Orca still
finds and deletes its box.

On sleep (**Suspend VM** in Orca), the box is paused: its processes stop and its files stay. Opening the workspace again
resumes the box, and Orca reconnects and picks up the agent conversation from its history. A
command that was running when the workspace went to sleep is stopped.

On destroy, the box is deleted. If create fails at any step, the box it made is deleted.

Closing Orca does not stop anything: agents keep working in the box, and Orca reattaches when you
open it again.

## Signing in your agents

Claude Code and Codex are preinstalled in every box. The first time an agent starts in a new
workspace, it asks you to log in: follow its prompt and finish the sign-in in your browser. You can
also use Orca's accounts: open **Settings**, choose the workspace's box (`Upstash Box <box-id>`) in
the **Host** menu, then **Accounts** > **Add Account**.

The login stays in that box, uses your own plan, and survives sleep. A new workspace is a new box,
so you log in again there. Don't copy a Claude login from your computer into a box: its refresh
token rotates, so the two copies sign each other out.

## Pushing to GitHub

The box gets your code without any GitHub credentials. To push from a workspace, there are three
ways:

- **Use your local `gh` login** (recommended): run setup with `--github`. On each create, the
  adapter reads your token with `gh auth token`, and Upstash Box's proxy adds it to the box's
  requests to github.com. `git` clone, fetch and push work in the box, but the token is never
  inside it: not in a file, not in the environment. The `gh` CLI in the box is not signed in by
  this.
- **Connect GitHub in the Upstash Console** (Box > Settings). Every new box then gets GitHub
  credentials for `git` and `gh` automatically. The token is written when the box is created and
  is not renewed inside the box, so a workspace open for many hours may need `gh auth login` to
  push again.
- **Log in inside the box:** run `gh auth login` and `gh auth setup-git` in the workspace's
  terminal. If GitHub is also connected in the Upstash Console, Box replaces this login with the
  console's token on every new box.

## Limits

- Upstash Box pauses idle boxes on its own after a while (1 hour on the free plan, 6 hours on paid
  plans) when nothing is connected. Orca doesn't know about that pause, and its reconnect does not
  wake the box, so the workspace stays on "Reconnecting". Suspend the workspace and open it
  again, or wake the box with
  `ssh -i ~/.upstash/box-orca/id_ed25519 <box-id>@us-east-1.box.upstash.com true`.
- When the box can't fetch from GitHub, the repository is uploaded as a git bundle, which must be
  100 MiB or smaller.
- Pushing needs `--github` or a GitHub login in the box. See [Pushing to GitHub](#pushing-to-github).
- With an Orca version that has no server build on its GitHub release, the adapter uploads the copy
  Orca cached on your Mac. Without that either, Orca installs its server over SSH on first
  connect, which can take several minutes.

## Uninstall

Remove the plugin in Orca, delete `~/.upstash/box-orca`, and remove the `orca …` SSH key in the
Upstash Console under Box > Settings > SSH Keys.
