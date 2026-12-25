--[[
Innsigle Colophon Filter for Quarto

Appends a colophon footer to any document covered by a verified Innsigle
claim in .innsigle/public/claims/. A claim matches when one of its
subjects' URIs ends with the document's project-relative source path AND
the subject's sha256 digest matches the current source bytes AND
.innsigle/public/verified.json lists that exact claim file as verified. The
filter does not check signatures itself: run
`innsigle verify --all --write-results` before every render. A matching
URI with a stale digest produces a render warning and no footer, so an
edited-but-not-resealed post never displays a seal that fails
verification. Re-run `innsigle seal <source>` after editing.

Claim filenames follow the canonical slug contract shared with
`innsigle seal` (PLAN-001 A1): the project-relative source path with
every run of non-alphanumeric characters collapsed to "-", plus
".attestation.json" (posts/hello/index.qmd →
posts-hello-index-qmd.attestation.json). The slug-named claim is checked
first; the remaining *.attestation.json files are scanned as a fallback so
legacy basename-named attestations keep working.

The attestation link points at /.well-known/innsigle/claims/<file>, which
the publish-innsigle post-render script copies into every rendered site.
--]]

local CLAIMS_DIR = ".innsigle/public/claims"
local RESULTS_FILE = ".innsigle/public/verified.json"

local function read_file(path)
  local f = io.open(path, "rb")
  if not f then
    return nil
  end
  local data = f:read("a")
  f:close()
  return data
end

-- sha256 via openssl, falling back to shasum / sha256sum; pandoc's Lua only
-- ships sha1. Returns lowercase hex or nil.
local function sha256_hex(data)
  local probes = {
    { "openssl", { "dgst", "-sha256" } },
    { "shasum", { "-a", "256" } },
    { "sha256sum", {} },
  }
  for _, p in ipairs(probes) do
    local ok, out = pcall(pandoc.pipe, p[1], p[2], data)
    if ok and out then
      local hex = out:match("(%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x%x)")
      if hex then
        return hex:lower()
      end
    end
  end
  return nil
end

local function warn(msg)
  io.stderr:write("WARNING (innsigle.lua): " .. msg .. "\n")
end

-- Canonical attestation filename for a project-relative source path
-- (PLAN-001 A1): non-alphanumeric runs → "-".
local function attestation_slug(rel)
  return (rel:gsub("[^%w]+", "-"):gsub("^-+", ""):gsub("-+$", "")) .. ".attestation.json"
end

-- Extract a dotted scalar key (e.g. "ddx.id") from leading YAML front matter.
local function frontmatter_value(text, dotted_path)
  if not text or not dotted_path then
    return nil
  end
  local fm = text:match("^%-%-%-%s*\r?\n(.-)\r?\n%-%-%-[ \t]*[\r\n]")
  if not fm then
    return nil
  end
  local want = {}
  for part in dotted_path:gmatch("[^%.]+") do
    table.insert(want, part)
  end
  local stack = {}
  for line in (fm .. "\n"):gmatch("([^\r\n]*)\r?\n") do
    if line:match("%S") and not line:match("^%s*#") then
      local spaces, key, rest = line:match("^(%s*)([A-Za-z0-9_%.%-]+):(.*)$")
      if key then
        local indent = #spaces
        while #stack > 0 and stack[#stack].indent >= indent do
          table.remove(stack)
        end
        local trimmed = (rest or ""):match("^%s*(.-)%s*$")
        if trimmed == "" then
          table.insert(stack, { indent = indent, key = key })
        else
          local parts = {}
          for _, s in ipairs(stack) do
            for seg in s.key:gmatch("[^%.]+") do table.insert(parts, seg) end
          end
          for seg in key:gmatch("[^%.]+") do table.insert(parts, seg) end
          if #parts == #want then
            local match = true
            for i = 1, #want do
              if parts[i] ~= want[i] then match = false; break end
            end
            if match then
              local q = trimmed:match('^"(.-)"') or trimmed:match("^'(.-)'")
              return q or trimmed:gsub("%s+#.*$", "")
            end
          end
        end
      end
    end
  end
  return nil
end

-- True when the URI's path component equals "/<rel>" or ends with "/<rel>"
-- (project-pages base prefix). An exact segment match prevents index.qmd from
-- colliding across directories.
local function uri_matches(uri, rel)
  local path = uri:match("^%a[%w+.-]*://[^/]*(/.*)$")
  if not path then
    return false
  end
  if path == "/" .. rel then
    return true
  end
  return path:sub(-(#rel + 1)) == "/" .. rel
end

local function html_escape(s)
  return (tostring(s):gsub("[&<>\"]", {
    ["&"] = "&amp;",
    ["<"] = "&lt;",
    [">"] = "&gt;",
    ["\""] = "&quot;",
  }))
end

local function json_script_safe(raw)
  return (tostring(raw or ""):gsub("<", "\\u003c"))
end

local function truncate_middle(s, keep)
  if not s or #s <= keep * 2 + 1 then
    return s or ""
  end
  return s:sub(1, keep) .. "…" .. s:sub(-keep)
end

-- Innsigle merchant-mark monogram (DESIGN.md: no checkmark tropes).
-- Inherits text color so it stays subtle in the muted footer.
local SEAL_GLYPH = [[<svg class="innsigle-glyph" viewBox="0 0 64 64" width="16" height="16" aria-hidden="true"><circle cx="32" cy="32" r="29" fill="none" stroke="currentColor" stroke-width="4"/><circle cx="32" cy="32" r="22" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="3 3"/><g fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="square" stroke-linejoin="miter"><path d="M32 15 V47"/><path d="M23 22.5 L32 15 L41 22.5"/><path d="M24 30.5 H40"/><path d="M26 38.5 H38"/></g></svg>]]

local function well_known_prefix(issuer, rel)
  local key_url = issuer and issuer.key_url or ""
  local base_path = key_url:match("^https?://[^/]+(/.-)/%.well%-known/innsigle/keys%.json$")
  if base_path and base_path ~= "" then
    return base_path .. "/.well-known/innsigle"
  end
  return "/.well-known/innsigle"
end

-- Seal watermark plus an expandable attestation viewer. The attestation
-- JSON is embedded at render time so the viewer needs no fetch (and works
-- on sites behind an auth proxy). <details>/<summary> keeps it usable
-- without JS, on touch screens, and via keyboard; hover only highlights
-- the seal.
local function colophon_block(claim, raw_json, claim_file, subject, keys_doc, rel, verified_reviews)
  local payload = claim.payload or {}
  local colo = payload.colophon or {}
  local issuer = payload.issuer or {}
  local sig = (claim.signatures or {})[1] or {}
  local digest = subject.digest or {}

  local composition = html_escape(colo.composition or "unknown")
  local issuer_name = html_escape(issuer.name or "unknown issuer")

  -- Key role and endorsement from .innsigle/public/keys.json (ADR-004)
  local role = ""
  local endorsement = nil
  if type(keys_doc) == "table" then
    for _, k in ipairs(keys_doc.keys or {}) do
      if k.key_id == issuer.key_id then
        role = k.role or ""
      end
    end
    for _, e in ipairs(keys_doc.endorsements or {}) do
      if e.subject_key_id == issuer.key_id then
        endorsement = e
      end
    end
  end
  local role_label = role == "build" and "build key" or (role == "human" and "human key" or "signing key")

  -- Ingredients list (FR-2 / FR-8)
  local ing_row = ""
  if type(colo.ingredients) == "table" and #colo.ingredients > 0 then
    local parts = {}
    for _, ing in ipairs(colo.ingredients) do
      local label = html_escape(ing.name or "?")
      if ing.role and ing.role ~= "" then
        label = label .. " (" .. html_escape(ing.role) .. ")"
      end
      table.insert(parts, label)
    end
    ing_row = '<dt>Ingredients</dt><dd>' .. table.concat(parts, " \194\183 ") .. '</dd>'
  end

  -- Declared human-input measure (CONTRACT-001 v1.1): colophon chrome text
  -- only — a maker declaration from the session journal, never a detection
  -- score, and never a new seal cue (COLO-05).
  local hi = colo.human_input
  local hi_pct = nil
  if type(hi) == "table" and type(hi.percent) == "number" then
    hi_pct = string.format("%d", hi.percent)
  end
  local seal_class = hi_pct and "innsigle-seal innsigle-seal--hi" or "innsigle-seal"
  local summary_extra = hi_pct
      and (' \194\183 <strong>' .. hi_pct .. '% human input</strong>')
    or ""
  local hi_row = ""
  if hi_pct then
    local function sub_pct(x)
      if type(x) == "table" and type(x.percent) == "number" then
        return string.format("%d%%", x.percent)
      end
      return "\226\128\147"
    end
    hi_row = '<dt>Human input</dt><dd>' .. hi_pct .. '% \226\128\148 direction '
      .. sub_pct(hi.direction) .. ' \194\183 contribution ' .. sub_pct(hi.contribution)
      .. ' \194\183 review ' .. sub_pct(hi.review)
      .. ' (method ' .. html_escape(tostring(hi.method or "?"))
      .. ', declared from the maker&#39;s session journal)</dd>'
  end

  -- Human review claims (ADR-005)
  local review_rows = ""
  for _, i in ipairs(verified_reviews) do
    local rpl = claim.reviews[i + 1].payload
    local rev = rpl.review
    local who = html_escape(rev.reviewer.name or rev.reviewer.key_id)
    local stale = rpl.subjects[1].digest.value ~= digest.value
    local scope = type(rev.scope) == "string" and rev.scope or "partial"
    review_rows = review_rows
      .. '<dt>Human review</dt><dd>' .. (stale and "stale review" or "reviewed")
      .. ' by ' .. who .. ' (' .. html_escape(scope) .. ', '
      .. html_escape(rpl.issued_at) .. ')</dd>'
  end

  -- Evidence ledger summary (ADR-006)
  local evidence_row = ""
  if type(colo.evidence) == "table" and type(colo.evidence.totals) == "table" then
    evidence_row = '<dt>Evidence ledger</dt><dd>'
      .. html_escape(colo.evidence.schema or "?") .. ' \226\128\148 '
      .. html_escape(tostring(colo.evidence.totals.units or "?"))
      .. ' units (declared; verify with <code>--evidence</code>)</dd>'
  end

  local trust_line = '<p class="innsigle-trust">The signature is not a detector and not a truth guarantee.</p>'
  if endorsement and endorsement.attestation_url then
    trust_line = '<p class="innsigle-trust">This build key is <a href="'
      .. html_escape(endorsement.attestation_url)
      .. '">endorsed by the human key</a> for build signing; the signature is not a detector and not a truth guarantee.</p>'
  elseif role == "human" then
    trust_line = '<p class="innsigle-trust">Human-controlled key, held outside CI; the signature is not a detector and not a truth guarantee.</p>'
  end

  local wk = well_known_prefix(issuer, rel)
  local att_href = html_escape(wk .. "/claims/" .. claim_file)
  local keys_href = html_escape(issuer.key_url or (wk .. "/keys.json"))

  local html = table.concat({
    '<div class="innsigle-colophon" data-innsigle-role="', html_escape(role), '" data-innsigle-composition="', composition, '">',
    '<script type="application/innsigle+json">', json_script_safe(raw_json), '</script>',
    '<details class="', seal_class, '">',
    '<summary title="View Innsigle attestation">',
    SEAL_GLYPH,
    '<span>Innsigle seal: <strong>', composition, '</strong>', summary_extra, ' by ', issuer_name, '</span>',
    '</summary>',
    '<div class="innsigle-viewer">',
    '<p class="innsigle-covers">The signature covers the markdown source of this page, not these HTML bytes. This page quotes that seal; verify it against the source file.</p>',
    '<dl>',
    '<dt>Composition</dt><dd>', composition, '</dd>',
    ing_row,
    hi_row,
    review_rows,
    evidence_row,
    '<dt>Issuer</dt><dd>', issuer_name, ' <code>', html_escape(issuer.id or ""), '</code></dd>',
    '<dt>Signing key</dt><dd><a href="', keys_href, '"><code>',
    html_escape(truncate_middle(issuer.key_id or "", 12)), '</code></a> (', html_escape(role_label), ')</dd>',
    '<dt>Signed source</dt><dd><code>', html_escape(rel or ""), '</code></dd>',
    '<dt>Signed</dt><dd>', html_escape(sig.signed_at or payload.issued_at or "unknown"), '</dd>',
    '<dt>Content digest</dt><dd><code>', html_escape(digest.alg or ""), ":",
    html_escape(truncate_middle(digest.value or "", 8)), '</code></dd>',
    '</dl>',
    trust_line,
    '<details class="innsigle-raw"><summary>Raw attestation JSON</summary>',
    '<pre>', html_escape(raw_json), '</pre></details>',
    '<p class="innsigle-links"><a href="', att_href, '">attestation file</a> · ',
    '<a href="', keys_href, '">issuer keys</a></p>',
    '</div>',
    '</details>',
    '</div>',
  })

  return pandoc.RawBlock("html", html)
end

-- Decode a claim and list its subjects that cover `rel` (all of them when the
-- claim was matched by stable front-matter id). Raises on a malformed claim.
local function covering_subjects(raw, rel, matched_by_id)
  local claim = quarto.json.decode(raw)
  local subjects = {}
  for _, subject in ipairs(claim.payload.subjects) do
    if matched_by_id or uri_matches(subject.uri or "", rel) then
      table.insert(subjects, subject)
    end
  end
  return claim, subjects
end

-- Try one claim file. Returns the modified doc when the claim covers
-- `rel` with a fresh digest and `checked`, its verified.json entry, still
-- describes the claim file. A missing or outdated entry is reported once per
-- build by publish-innsigle; a malformed claim is reported by the verify step.
local function try_claim(doc, claims_dir, name, rel, input, keys_doc, matched_by_id, checked)
  if not checked then
    return nil
  end
  local raw = read_file(pandoc.path.join({ claims_dir, name }))
  local parsed, claim, subjects = pcall(covering_subjects, raw, rel, matched_by_id)
  if not parsed or #subjects == 0 or sha256_hex(raw) ~= checked.sha256 then
    return nil
  end
  if not checked.verified then
    warn(rel .. ": claim " .. name .. " did not verify (edited since sealing? see "
      .. "`innsigle verify --all`); no colophon rendered")
    return nil
  end
  for _, subject in ipairs(subjects) do
    local digest = subject.digest or {}
    if digest.alg ~= "sha256" then
      warn(rel .. ": claim " .. name .. " uses unsupported digest alg '"
        .. tostring(digest.alg) .. "'; no colophon rendered")
    elseif sha256_hex(read_file(input)) ~= digest.value then
      warn(rel .. ": source bytes no longer match claim " .. name
        .. " (edited since sealing?); re-run `innsigle seal` "
        .. "-- no colophon rendered")
    else
      doc.blocks:insert(colophon_block(claim, raw, name, subject, keys_doc, rel, checked.reviews))
      return doc
    end
  end
  return nil
end

function Pandoc(doc)
  if not quarto.doc.is_format("html") then
    return nil
  end

  local project_dir = quarto.project.directory
  local input = quarto.doc.input_file
  if not project_dir or not input then
    return nil
  end

  local rel = pandoc.path.make_relative(input, project_dir)
  local claims_dir = pandoc.path.join({ project_dir, CLAIMS_DIR })
  local ok, entries = pcall(pandoc.system.list_directory, claims_dir)
  if not ok then
    return nil
  end

  local keys_raw = read_file(pandoc.path.join({ project_dir, ".innsigle/public/keys.json" }))
  local _, keys_doc = pcall(quarto.json.decode, keys_raw or "")
  if type(keys_doc) ~= "table" then keys_doc = nil end

  local results_raw = read_file(pandoc.path.join({ project_dir, RESULTS_FILE }))
  local results = results_raw and quarto.json.decode(results_raw).claims or {}

  -- Check stable front-matter document id (ADR-005 D5) when configured.
  local id_slug = nil
  local cfg_raw = read_file(pandoc.path.join({ project_dir, ".innsigle/config.json" }))
  local cfg_ok, cfg = pcall(quarto.json.decode, cfg_raw or "")
  if cfg_ok and type(cfg) == "table" and type(cfg.attestation_key) == "table" and cfg.attestation_key.frontmatter then
    local doc_id = frontmatter_value(read_file(input), cfg.attestation_key.frontmatter)
    if doc_id and doc_id ~= "" then
      id_slug = "id-" .. doc_id .. ".attestation.json"
    end
  end

  -- Stable id first, then canonical path slug (PLAN-001 A1), then legacy fallback.
  local slug = attestation_slug(rel)
  local ordered = {}
  local id_present = false
  for _, name in ipairs(entries) do
    if id_slug and name == id_slug then
      table.insert(ordered, 1, name)
      id_present = true
    elseif name == slug then
      table.insert(ordered, id_present and 2 or 1, name)
    elseif name:match("%.attestation%.json$") then
      table.insert(ordered, name)
    end
  end

  for _, name in ipairs(ordered) do
    local sealed = try_claim(doc, claims_dir, name, rel, input, keys_doc, id_slug ~= nil and name == id_slug,
      results[name])
    if sealed then
      return sealed
    end
  end

  return nil
end
