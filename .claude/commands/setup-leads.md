---
description: One-time setup - check Node and the Chrome extension, then choose the browser and LinkedIn account to use. Run again to change them.
---

# Set up the lead agent

The user may be non-technical. Use short plain sentences. Ask one thing at a time. Never show raw
JSON or error codes without saying what they mean. Report each step as one line starting with ✅
or ❌, and for every ❌ give the exact thing to click or type. Stop at the first ❌ that blocks
the later steps.

1. **Node and folders.** Run `node scripts/doctor.mjs`.
   - Command not found: Node.js is missing. Tell them to install the LTS version from
     https://nodejs.org, close this window, and start again.
   - `node.ok` false: same, they need a newer version.
   - `wsl` true: Chrome integration does not work in WSL. Run Claude Code directly in Windows.
2. **Chrome connection.** Load the tools with ToolSearch
   `select:mcp__claude-in-chrome__list_connected_browsers,mcp__claude-in-chrome__select_browser,mcp__claude-in-chrome__switch_browser,mcp__claude-in-chrome__tabs_context_mcp,mcp__claude-in-chrome__tabs_create_mcp,mcp__claude-in-chrome__navigate,mcp__claude-in-chrome__get_page_text,mcp__claude-in-chrome__computer,mcp__claude-in-chrome__javascript_tool,mcp__claude-in-chrome__tabs_close_mcp`,
   then call `list_connected_browsers`.
   - Tools not found: Claude was started without Chrome. Tell them to type `/exit`, then start
     with `claude --chrome`.
   - No browser: 1) open Chrome (or Edge), 2) install the extension from
     https://chromewebstore.google.com/detail/claude/fcoeoabgfenejglbffodgkkbkcdhcgfn,
     3) sign in to it with the same Claude account used here, 4) type `/chrome` and choose
     "Reconnect extension". After a first install, restart Chrome.
3. **Choose the browser.** Ask "Which browser should I use?" (AskUserQuestion): one option per
   connected browser (name and operating system), plus "Let me click it in the browser". Ask even
   if there is only one. Then call `select_browser`, or `switch_browser` for the last option
   (tell them to click "Connect" in the browser they want). Never pick one yourself. Save it:
   `node scripts/leads.mjs set-browser --id <deviceId> --name "<name>"`. If you cannot tell the
   `deviceId` after `switch_browser`, call `list_connected_browsers` and use the one in use.
4. **Choose the LinkedIn account.** Tell the user: "A permission box may appear asking to let
   Claude use linkedin.com. Choose the option that allows it for this session." Create one new
   tab, open `https://www.linkedin.com/feed/`, and read it.
   - A captcha, security check or warning: say what you saw, ask them to check the account
     themselves, and stop. Do not load another LinkedIn page.
   - Not logged in: ask them to log in themselves in that browser and tell you when done. Never
     type anything on LinkedIn yourself.
   - Logged in: find the profile slug in the "Me" / profile card link (`/in/<slug>`) and the
     display name (a read-only `javascript_tool` DOM query is fine). Tell them that LinkedIn can
     restrict accounts used with automation, and ask "Use the account <name>?" (AskUserQuestion).
   - Yes: `node scripts/leads.mjs set-account --slug <slug> --name "<name>"`.
   - No: ask them to switch account in that browser, or choose another browser (back to 3).
5. Close the tab you opened. Say which browser and account were saved, and finish with the next
   thing to type: `/research-leads <your Google Sheet link> --limit 3` or
   `/enrich-leads <your Google Sheet link> --limit 3`.
