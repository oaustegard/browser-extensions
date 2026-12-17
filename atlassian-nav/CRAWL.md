# Crawl brief: verify and complete the Atlassian Nav page graph

This is a task for a Claude with a browser signed in to a Jira, Confluence and Bitbucket Data Center instance.
Check every page in `data/navgraph.json` against the instance, add the pages it is missing, and return the
result as patch files (format below). Oskar brings the patches back to a Claude Code session, which applies
them with `tools/merge_crawl.py`, runs the tests and the eval, and commits.

Read these two files first:

- https://raw.githubusercontent.com/oaustegard/browser-extensions/main/atlassian-nav/data/navgraph.json
- https://raw.githubusercontent.com/oaustegard/browser-extensions/main/atlassian-nav/data/eval.json

## Rules

1. **Look, never change.** Open pages and menus only. Do not press Save, Create, Delete, Add, Publish or
   Release, and close any dialog with Cancel. This is a shared dev server.
2. **Nothing from the instance goes into the patch.** The repository is public. A patch holds URL templates with
   `{placeholders}`, Atlassian's own page titles, and version numbers. It never holds the hostname, a real
   project, space or repository key, a page id, a person's name, a group name, a custom field name, or text
   from anyone's content.
3. **Scope is what an end user and a project-level administrator can reach**: Jira project administrator and
   board administrator, Confluence space administrator, Bitbucket project and repository administrator. If the
   account is a system administrator, leave out pages under Jira Administration, Confluence General
   Configuration and Bitbucket Administration, and list in `notes.sysadmin_only` any page you meet that
   only a system administrator can open.
4. **Core apps only**, plus Automation for Jira when it is installed. For other Marketplace apps, list their
   names in `notes.apps_seen` and add no pages.

## Steps

1. Read each app's version from the page footer (Jira, Confluence) or Help → About (Bitbucket). Put them in
   `verified_on`.
2. Pick one project, board, space, page and repository you can administer. Substitute their keys for
   `{project}`, `{board}`, `{space}`, `{pageId}`, `{bbproject}` and `{repo}` when you open a template; keep
   the placeholders in the patch.
3. For each node, open its `url` under the app's base URL and compare what loads with the node's `title` and
   `path`:
   - The right page loads and the breadcrumb matches: add the id to `verified`.
   - The page exists at another URL, or its label or menu path differs: put the corrections in `fix`.
     Write `path` as the labels you clicked through, starting with the app name, exactly as the UI spells
     them. If the URL holds a numeric id you cannot template (such as `pid=10000`), point `url` at the nearest
     templatable page and give the last click in `tip`.
   - The page is only a dialog: point `url` at the page the dialog opens from and say what to click in `tip`.
   - No such page exists in this version: put the id in `remove` with the reason.
4. Walk every menu in scope and add each page the graph lacks to `add`:
   - Jira: every item in the project settings sidebar, every board settings tab, the project sidebar, the
     profile menu and the profile page's tabs, and the Issues, Boards, Projects and Dashboards menus.
   - Confluence: every Space tools tab (Overview, Permissions, Content tools, Look and feel, Integrations), the
     page's ••• menu, the profile menu and the profile page's tabs.
   - Bitbucket: every item in the repository settings and project settings sidebars, the repository sidebar,
     and Manage account.

   Aim for 150 to 200 nodes in all. Write `desc` as one or two sentences on what the page does and who can use
   it, and give 3 to 6 `aliases` in the words a user would type, typos and vague phrasing included.
5. For one Jira issue, one Jira board, one Confluence page and one Bitbucket repository page, list the names
   (not the values) of the page's `<meta name="ajs-...">` tags in `notes.meta_tags`. `lib/rank.js`
   `parseContext()` reads `ajs-space-key`, `ajs-page-id`, `ajs-remote-user` and `ajs-project-key`; say which
   of those exist and what other tags would carry a project, board, space or repository.
6. Add about 100 queries to `eval_add`, so the set reaches 150, in the words a user would type, spread across
   the three apps. Give each one the app the user is in and the ids that count as a correct answer. About 1 in
   10 should have no answer at this level (`"expect": []`), such as system-admin tasks.

## Patch format

One JSON object per file. All keys are optional. If a patch grows past what you can return in one reply, split
it into several files; they apply in order, and a later file may refer to ids added by an earlier one.

```json
{
  "verified_on": {"jira": "9.12.4", "confluence": "8.5.6", "bitbucket": "8.19.2"},
  "verified": ["jira.dashboard", "jira.pc.roles"],
  "fix": {
    "bb.rs.reviewers": {"url": "/projects/{bbproject}/repos/{repo}/settings/default-reviewers",
                        "path": ["Bitbucket", "Repository settings", "Default reviewers"]}
  },
  "add": [
    {"id": "jira.pc.example", "app": "jira", "title": "Page title as shown",
     "path": ["Jira", "Project settings", "Page title as shown"],
     "url": "/plugins/servlet/project-config/{project}/example",
     "desc": "What the page does and who can use it.",
     "aliases": ["user wording", "another way to say it", "typo'd variant"],
     "tip": "Optional: the last click when the URL cannot reach the exact view."}
  ],
  "remove": {"conf.st.orphans": "No Orphaned pages tab in Confluence 8.5"},
  "workflows_add": [
    {"id": "wf.jira.example", "app": "jira", "title": "Task in user words", "desc": "...",
     "aliases": ["..."], "steps": [{"node": "jira.pc.roles", "do": "What to do on that page"}]}
  ],
  "eval_add": [{"q": "how do i let contractors see one ticket", "app": "jira", "expect": ["jira.pc.issuesecurity"]}],
  "notes": {
    "meta_tags": {"jira issue": ["ajs-..."], "jira board": [], "confluence page": [], "bitbucket repo": []},
    "sysadmin_only": ["Jira > ... (path)"],
    "apps_seen": ["..."],
    "open_questions": ["..."]
  }
}
```

Ids follow the existing scheme: `jira.*`, `jira.pc.*` (project settings), `conf.*`, `conf.st.*` (space tools),
`bb.*`, `bb.rs.*` (repository settings), `bb.ps.*` (project settings), `wf.<app>.*` (workflows). Allowed
placeholders: `{project}`, `{board}`, `{space}`, `{pageId}`, `{bbproject}`, `{repo}`, `{user}`.
