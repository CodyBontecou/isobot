-- isobot in Rex: see the runner's queue in a tab and manage its jobs from the command palette.
--
-- Load it from ~/.config/rex/init.lua (it runs from the live checkout, so merged changes arrive with the runner's
-- self-update):
--
--   dofile(os.getenv("HOME") .. "/dev/isobot/runner/rex/isobot.lua")
--
-- then `rex config reload`. Set ISOBOT_ROOT before the dofile to use another checkout (one with runner/dist built).
--
-- Actions (command palette, `rex do <name>`, or a key):
--   isobot_queue    isobot: Queue            Opens the "isobot queue" tab (`runner queue --watch`), or shows it if it's open
--   isobot_manage   isobot: Manage a Job…    Pick a job (each shows where it came from), then: open the issue or PR, open it in Claude Code, follow its timeline, build it again,
--                                            stop it, dismiss it, or send isobot a note about it
--   isobot_pause    isobot: Pause or Resume  Stops or restarts new work (running builds finish), like `runner pause`
--   isobot_stores   isobot: Store Numbers    Opens the "app stores" tab (`runner stores --watch`): App Store + Google Play
--                                            money, downloads and subscriptions from what the runner already keeps,
--                                            or shows it if it's open
--   isobot_managed  isobot: Managed Apps     Opens the "managed" tab (`runner managed --watch`): every app and site isobot
--                                            manages, by area (SEO, AEO, websites, ASO, security, releases…), and what
--                                            needs you, or shows it if it's open
--
-- Every change goes through the runner's own CLI (`runner job`, `say`, `pause`, `resume`), so it is the same label
-- change the board and Discord make, and it lands on the job's timeline.

local HOME = os.getenv("HOME")
local ROOT = rawget(_G, "ISOBOT_ROOT") or (HOME .. "/dev/isobot")
local MAIN = ROOT .. "/runner/dist/main.js"
local TAB = "isobot queue"
local PATH = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

local function exists(file)
  local f = io.open(file, "r")
  if f then f:close() return true end
  return false
end

local NODE = "node"
for _, candidate in ipairs({ "/opt/homebrew/bin/node", "/usr/local/bin/node" }) do
  if exists(candidate) then NODE = candidate break end
end

-- Runs `runner <args…>` and returns its output; raises the runner's own message when it fails.
local function runner(args, timeout)
  local argv = { NODE, MAIN }
  for _, a in ipairs(args) do argv[#argv + 1] = a end
  local r, err = rex.exec(argv, { cwd = ROOT, timeout = timeout or 25, env = { PATH = PATH } })
  if r == nil then error("isobot: couldn't run the runner: " .. tostring(err), 0) end
  if r.timed_out then error("isobot: the runner took too long to answer", 0) end
  local out = (r.stdout or ""):gsub("%s+$", "")
  if not r.ok then
    local msg = ((r.stderr ~= "" and r.stderr) or out or ""):gsub("%s+$", "")
    error("isobot: " .. (msg ~= "" and msg or ("runner exited " .. tostring(r.code))), 0)
  end
  return out
end

local function snapshot()
  local data = rex.json.decode(runner({ "queue", "--json" }))
  if type(data) ~= "table" then error("isobot: the runner's queue wasn't JSON", 0) end
  return data
end

local function short(job)
  return (job.repo:match("/(.+)$") or job.repo) .. "#" .. tostring(job.number)
end

-- ── The queue tab ────────────────────────────────────────────────────────────

local function find_tab(label)
  label = label or TAB
  local list = rex.call("session.list", {})
  for _, s in ipairs((list and list.sessions) or {}) do
    local view = rex.call("session.view", { session_id = s.session_id })
    for _, w in ipairs((view and view.windows) or {}) do
      if w.label == label then return s.session_id, w.window_id end
    end
  end
  return nil
end

local function session_named(label)
  local list = rex.call("session.list", {})
  for _, s in ipairs((list and list.sessions) or {}) do
    if s.label == label then return s.session_id end
  end
  return nil
end

local function show(ctx, session_id, window_id)
  rex.call("session.focus_window", { session_id = session_id, window_id = window_id })
  if ctx.client_id then rex.client.queue("session.select", { session_id = session_id, window_id = window_id }) end
end

rex.action{
  name = "isobot_queue",
  title = "isobot: Queue",
  description = "What isobot is building, what's queued next, and what waits on CI or review, live",
  category = "isobot",
  keywords = "runner jobs builds queue",
  run = function(ctx)
    local sid, wid = find_tab()
    if sid then
      show(ctx, sid, wid)
      return { session_id = sid, window_id = wid }
    end
    -- autotab files tabs under ~/dev/isobot in the "isobot" session; start it there so it isn't moved later.
    sid = session_named("isobot") or ctx.session_id
    if not sid then error("isobot: no session to open the queue in", 0) end
    local res, err = rex.call("session.new_window", {
      session_id = sid,
      window_label = TAB,
      layout = { block = {
        flavor = "com.superlogical.terminal.shell",
        label = TAB,
        options = { cwd = ROOT, command = { NODE, MAIN, "queue", "--watch" } },
      } },
    })
    if not res then error("isobot: couldn't open the queue tab: " .. tostring(err), 0) end
    show(ctx, sid, res.window_id)
    return { session_id = sid, window_id = res.window_id }
  end,
}

-- ── Managing a job ───────────────────────────────────────────────────────────

local SECTIONS = {
  { key = "building", label = "building", icon = "gear" },
  { key = "queued", label = "queued", icon = "clock" },
  { key = "failed", label = "failed", icon = "tag" },
  { key = "waiting", label = "waiting", icon = "branch" },
}

local function job_items(data)
  local items, jobs = {}, {}
  for _, section in ipairs(SECTIONS) do
    for i, job in ipairs(data[section.key] or {}) do
      local where = section.label
      if section.key == "queued" then where = "starts " .. tostring(job.position or i) end
      where = (job.origin or "?") .. " · " .. (job.severity or "–") .. " · " .. where
      if job.prNumber then where = where .. " · PR #" .. tostring(job.prNumber) end
      if job.runner then where = where .. " · @" .. job.runner end
      items[#items + 1] = {
        id = job.id,
        title = short(job) .. "  " .. job.title,
        subtitle = job.note,
        icon = section.icon,
        detail = where,
      }
      jobs[job.id] = job
    end
  end
  return items, jobs
end

-- Opens a link in the Rex app that ran the action, so it opens on the device you're using (the MacBook, the phone),
-- not on the Mac the Rex server runs on. From the CLI (no app), it falls back to `open` on this Mac.
local function open_url(ctx, url)
  if ctx.client_id then
    rex.client.queue("client.url.open", { url = url })
    return
  end
  local r = rex.exec({ "/usr/bin/open", url }, { timeout = 10 })
  if not r or not r.ok then error("isobot: couldn't open " .. url, 0) end
end

local function follow_timeline(ctx, job)
  local sid = session_named("isobot") or ctx.session_id
  local res, err = rex.call("session.new_window", {
    session_id = sid,
    window_label = "isobot " .. short(job),
    layout = { block = {
      flavor = "com.superlogical.terminal.shell",
      label = "isobot " .. short(job),
      options = { cwd = ROOT, command = { NODE, MAIN, "inspect", job.ref, "--follow" } },
    } },
  })
  if not res then error("isobot: couldn't open the timeline: " .. tostring(err), 0) end
  show(ctx, sid, res.window_id)
end

-- The actions that make sense for a job in this section, in menu order.
local function job_actions(job)
  local a = {}
  a[#a + 1] = { id = "issue", title = "Open the issue on GitHub", icon = "globe" }
  if job.prUrl then
    a[#a + 1] = { id = "pr", title = "Open PR #" .. tostring(job.prNumber) .. " on GitHub", icon = "branch" }
  end
  a[#a + 1] = { id = "claude", title = "Open it in Claude Code", subtitle = "A new tab: the builder's session forked, or a new one given the job", icon = "terminal" }
  a[#a + 1] = { id = "timeline", title = "Follow its timeline in a tab", subtitle = "runner inspect --follow", icon = "terminal" }
  a[#a + 1] = { id = "say", title = "Send isobot a note about it…", subtitle = "Like replying in its Discord thread", icon = "person" }
  if job.section == "failed" then
    a[#a + 1] = { id = "retry", title = "Build it again", subtitle = "Starts over now instead of waiting for the auto-retry", icon = "plus" }
  end
  if job.section ~= "failed" then
    a[#a + 1] = { id = "stop", title = "Stop it", subtitle = "Ends a running build and takes it out of the queue; Build again lifts it", icon = "tag" }
  else
    a[#a + 1] = { id = "stop", title = "Stop it", subtitle = "No more auto-retries", icon = "tag" }
  end
  a[#a + 1] = { id = "dismiss", title = "Dismiss it…", subtitle = "Stops it, closes the issue and cleans up", icon = "tag" }
  return a
end

-- Runs one action on a job; returns the line to show next, or nil when nothing changed.
local function act(ctx, job, action)
  if action == "issue" then open_url(ctx, job.issueUrl) return "opened " .. short(job) end
  if action == "pr" then open_url(ctx, job.prUrl) return "opened PR #" .. tostring(job.prNumber) end
  if action == "timeline" then follow_timeline(ctx, job) return nil end
  -- rex.exec runs outside any terminal, so the runner is told which session to open the tab in.
  if action == "claude" then
    local argv = { "claude", job.ref }
    if ctx.session_id then argv[#argv + 1] = "--session" argv[#argv + 1] = ctx.session_id end
    -- and which app to take to the new tab (the one that ran the action).
    if ctx.client_id then argv[#argv + 1] = "--client" argv[#argv + 1] = ctx.client_id end
    return runner(argv, 60)
  end
  if action == "say" then
    local text = rex.ui.input{ title = "Note to isobot about " .. short(job), placeholder = "What should it do?", confirm = "Send" }
    if text == nil or text:match("^%s*$") then return nil end
    return runner({ "say", job.ref, text })
  end
  if action == "dismiss" then
    local sure = rex.ui.pick{
      title = "Dismiss " .. short(job) .. "? isobot stops it, closes the issue and removes its work",
      items = { { id = "yes", title = "Dismiss " .. short(job) }, { id = "no", title = "Cancel" } },
    }
    if sure ~= "yes" then return nil end
  end
  return short(job) .. ": " .. runner({ "job", action, job.ref })
end

rex.action{
  name = "isobot_manage",
  title = "isobot: Manage a Job…",
  description = "Pick a building, queued, failed or waiting job and open, follow, rebuild, stop or dismiss it",
  category = "isobot",
  keywords = "runner retry stop dismiss queue pr",
  args = { job = "string?", action = "string?" },
  run = function(ctx, args)
    local result = nil
    -- Loops so you can act on several jobs in a row; Esc ends it.
    while true do
      local data = snapshot()
      local items, jobs = job_items(data)
      local picked = args.job
      if picked == nil then
        local status = data.runner.alive and "" or "  (runner not answering)"
        if data.runner.paused then status = status .. "  (paused)" end
        picked = rex.ui.pick{
          title = (result and (result .. " · pick another job") or ("isobot jobs: " .. #(data.building or {}) .. " building, "
            .. #(data.queued or {}) .. " queued" .. status)),
          placeholder = "Filter by repo, number or title",
          items = items,
        }
        if picked == nil then return result and { result = result } or nil end
      end
      local job = jobs[picked:lower()] or jobs[picked]
      if not job then error("isobot: " .. picked .. " isn't in the queue", 0) end
      local action = args.action or rex.ui.pick{ title = short(job) .. "  " .. job.title, items = job_actions(job) }
      if action ~= nil then result = act(ctx, job, action) or result end
      -- The app opens a link only once the action has returned, so opening one ends the loop.
      if action == "issue" or action == "pr" then return { result = result } end
      -- Run with arguments (rex do isobot_manage job=… action=…): one action, no menus.
      if args.job ~= nil then return result and { result = result } or nil end
    end
  end,
}

rex.action{
  name = "isobot_pause",
  title = "isobot: Pause or Resume",
  description = "Stop or restart new work on this Mac's runner; running builds finish",
  category = "isobot",
  keywords = "runner pause resume drain",
  run = function(ctx)
    local data = snapshot()
    local choice = rex.ui.pick{
      title = data.runner.paused and "isobot is paused" or ("isobot is running: " .. #(data.building or {}) .. " building, " .. #(data.queued or {}) .. " queued"),
      items = data.runner.paused
        and { { id = "resume", title = "Resume", subtitle = "Start claiming new work again" } }
        or { { id = "pause", title = "Pause", subtitle = "No new work starts; running builds finish" } },
    }
    if choice == nil then return nil end
    return { result = runner({ choice }) }
  end,
}

-- ── Store numbers ────────────────────────────────────────────────────────────

local STORES_TAB = "app stores"

rex.action{
  name = "isobot_stores",
  title = "isobot: Store Numbers",
  description = "App Store and Google Play: proceeds, downloads, subscriptions, MRR and months, for every app",
  category = "isobot",
  keywords = "analytics revenue money sales proceeds downloads installs subscriptions mrr app store play dashboard",
  run = function(ctx)
    local sid, wid = find_tab(STORES_TAB)
    if sid then
      show(ctx, sid, wid)
      return { session_id = sid, window_id = wid }
    end
    sid = session_named("isobot") or ctx.session_id
    if not sid then error("isobot: no session to open the store numbers in", 0) end
    local res, err = rex.call("session.new_window", {
      session_id = sid,
      window_label = STORES_TAB,
      layout = { block = {
        flavor = "com.superlogical.terminal.shell",
        label = STORES_TAB,
        options = { cwd = ROOT, command = { NODE, MAIN, "stores", "--watch", "300" } },
      } },
    })
    if not res then error("isobot: couldn't open the store numbers: " .. tostring(err), 0) end
    show(ctx, sid, res.window_id)
    return { session_id = sid, window_id = res.window_id }
  end,
}

-- ── Managed apps ─────────────────────────────────────────────────────────────

local MANAGED_TAB = "managed"

rex.action{
  name = "isobot_managed",
  title = "isobot: Managed Apps",
  description = "Every app and site isobot manages, by area: builds, releases, SEO, AEO, websites, ASO, pricing, security",
  category = "isobot",
  keywords = "managing apps sites websites seo aeo aso security pricing parity growth ads translations areas dashboard overview",
  run = function(ctx)
    local sid, wid = find_tab(MANAGED_TAB)
    if sid then
      show(ctx, sid, wid)
      return { session_id = sid, window_id = wid }
    end
    sid = session_named("isobot") or ctx.session_id
    if not sid then error("isobot: no session to open the managed apps in", 0) end
    local res, err = rex.call("session.new_window", {
      session_id = sid,
      window_label = MANAGED_TAB,
      layout = { block = {
        flavor = "com.superlogical.terminal.shell",
        label = MANAGED_TAB,
        options = { cwd = ROOT, command = { NODE, MAIN, "managed", "--watch" } },
      } },
    })
    if not res then error("isobot: couldn't open the managed apps: " .. tostring(err), 0) end
    show(ctx, sid, res.window_id)
    return { session_id = sid, window_id = res.window_id }
  end,
}
