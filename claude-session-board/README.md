# Claude Session Board

A Kanban board of your Claude Code sessions on claude.ai: Waiting on you, Working, Ready for review, Done. Click the toolbar icon to open it in its own window, or to bring that window forward.

It uses the login you already have in the browser. There is no API key, server or scheduled job, and only your organization choice is stored, and nothing is sent anywhere except claude.ai. The board only reads; each card links to its session.

- Refreshes every 20 seconds while its window is visible, and when you return to it
- Has an organization picker when your account belongs to more than one, and remembers the choice in that browser profile
- Filters by title, repository, tag or summary text
- Can include the newest 100 archived sessions

## Install

1. Download the zip from this release and unzip it, or clone the repository
2. Open `chrome://extensions/` and turn on Developer mode
3. Choose **Load unpacked** and select the `claude-session-board` folder

## How it gets the data

The board calls `https://claude.ai/v1/code/sessions`, the endpoint behind the sidebar on claude.ai/code. If claude.ai refuses a request from the extension, it repeats the request from an open claude.ai tab, which is what the `scripting` permission is for.

The organization list comes from `https://claude.ai/api/organizations`. Both endpoints are undocumented. If Anthropic changes one, the board shows an error until the extension is updated.
